// Testnet spike against T3, one stage at a time:
//
//   npm run spike -- handshake        # no credentials: trust anchor + encrypted session
//   npm run spike -- admin            # tenant admin session (needs the developer key)
//   npm run spike -- deploy           # register the contract, create the kp-* maps, init
//   npm run spike -- seat <email>     # member email-OTP DID → createAgent(+initialCredits) → updateAgent(ownerDid)
//                                     #   → member's own updateMemberDelegation (allowed_hosts = upstream)
//   npm run spike -- pool <email>     # owner email-OTP session → create-pool → seal-key (Qwen key from ~/.config/qwen) → pool-status
//   npm run spike -- latency [n]      # n (default 20, max 30) `invoke` chat calls with the seat key → p50/p95 vs the 30 s cap
//                                     #   (needs an ACTIVE seat bound to the pool: `flow --keep` leaves one; plain `flow`
//                                     #   revokes its seat at the end, and `seat` alone binds nothing)
//   npm run spike -- usage            # getOrgUsageReport + getOrgActivityCountForWindow
//   npm run spike -- flow <owner email> <member email> [--keep]
//                                     # the whole core flow through the real API router (server/) on testnet:
//                                     #   owner ticket → session → invite → member claim-seat → session → /api/join
//                                     #   → member edge → discoverCheckDelegation → chat via the proxy → wrong model 400
//                                     #   → cap 429 (no egress) → revoke → 401, fingerprint unchanged
//                                     #   (`--keep` stops after the cap 429 and leaves the seat active for `latency`)
//
// Credentials are read from ~/.config/t3/keypool.env (T3_API_KEY=, optional T3_ORG_DID=),
// never from this repo. Spike state that must persist between stages (contract name and version,
// pool id, the seat's DIDs and its one-time API key) goes to ~/.config/t3/keypool-spike.json, mode
// 0600, never into the repo. Emails are redacted from everything saved to evidence/; DIDs are
// truncated in the stage summaries (`usage` saves T3's report verbatim, with any DIDs it carries).
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  T3nClient,
  getNodeUrl,
  invoke,
  loadWasmComponent,
  resolveTrustAnchor,
  setEnvironment,
} from "@terminal3/t3n-sdk";
import { createHash, randomBytes } from "node:crypto";
import { discoverCheckDelegation } from "@terminal3/t3n-sdk";
import { openSession, seatGrants, SeatAdmin, shortDid, redactEmails, sha256Hex } from "../t3/src/index.js";
import { createRouter } from "../server/src/index.js";
import { t3Ports } from "../server/src/t3ports.js";

const ROOT = new URL("..", import.meta.url).pathname;
const EVIDENCE = join(ROOT, "evidence");
const CREDS = join(homedir(), ".config", "t3", "keypool.env");
const STATE = join(homedir(), ".config", "t3", "keypool-spike.json");
const QWEN = join(homedir(), ".config", "qwen", "qwen.env");
const MODEL = "qwen3.8-flash";
const CONTRACT_TAIL = "keypool";
const MAP_TAILS = ["kp-config", "kp-keys", "kp-pools", "kp-seats", "kp-invites", "kp-tickets", "kp-enroll", "kp-index", "kp-revoked"];
const UPSTREAM_HOST = "dashscope-intl.aliyuncs.com";
const SDK_VERSION = JSON.parse(readFileSync(join(ROOT, "node_modules/@terminal3/t3n-sdk/package.json"), "utf8")).version as string;

function save(name: string, data: unknown) {
  mkdirSync(EVIDENCE, { recursive: true });
  const body = JSON.stringify(redactEmails({ ...(data as object), sdk: SDK_VERSION, recorded_at: new Date().toISOString() }), null, 2);
  writeFileSync(join(EVIDENCE, `spike-${name}.json`), body + "\n");
  console.log(`→ evidence/spike-${name}.json`);
}

function envFile(path: string, hint: string): Record<string, string> {
  if (!existsSync(path)) throw new Error(`missing ${path} (${hint})`);
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

function creds(): Record<string, string> {
  const c = envFile(CREDS, "claim the T3 developer key first; save T3_API_KEY to ~/.config/t3/keypool.env");
  if (!c.T3_API_KEY) throw new Error(`${CREDS} has no T3_API_KEY`);
  return c;
}

interface SpikeState {
  contract?: string;
  version?: string;
  pool?: string;
  owner_did?: string;
  member_did?: string;
  agent_did?: string;
  seat_api_key?: string;
}

function loadState(): SpikeState {
  return existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as SpikeState) : {};
}

function saveState(patch: SpikeState) {
  mkdirSync(join(homedir(), ".config", "t3"), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...loadState(), ...patch }, null, 2), { mode: 0o600 });
  chmodSync(STATE, 0o600); // `mode` above applies only when the file is created
}

function need<K extends keyof SpikeState>(st: SpikeState, k: K, stage: string): string {
  const v = st[k];
  if (!v) throw new Error(`${STATE} has no ${k}; run the \`${stage}\` stage first`);
  return v;
}

async function otpSession(email: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await openSession({ kind: "email", email, getOtpCode: () => rl.question(`one-time code sent to the inbox; code: `) });
  } finally {
    rl.close();
  }
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function adminSession() {
  const c = creds();
  const s = await openSession({ kind: "eth", privateKey: c.T3_API_KEY });
  return { s, orgDid: c.T3_ORG_DID || s.did };
}

async function timed<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now();
  const r = await f();
  return [r, Math.round(performance.now() - t0)];
}

const stages: Record<string, (args: string[]) => Promise<void>> = {
  async handshake() {
    setEnvironment("testnet");
    const [wasmComponent, wasmMs] = await timed(() => loadWasmComponent());
    const [trustAnchor, anchorMs] = await timed(() => resolveTrustAnchor("testnet"));
    const nodeUrl = getNodeUrl();
    const client = new T3nClient({ baseUrl: nodeUrl, wasmComponent, trustAnchor });
    const [, handshakeMs] = await timed(() => client.handshake());
    const anchor = trustAnchor as unknown as Record<string, unknown>;
    save("handshake", {
      stage: "handshake",
      env: "testnet",
      node_url: nodeUrl,
      trust_anchor: {
        unsafe: "unsafe_trust_server" in anchor,
        keys: Object.keys(anchor).sort(),
        expected_peer_ids: Array.isArray(anchor.expected_peer_ids) ? anchor.expected_peer_ids.length : null,
      },
      ms: { load_wasm: wasmMs, resolve_trust_anchor: anchorMs, handshake: handshakeMs },
      result: "ok",
    });
  },

  async admin() {
    const { s, orgDid } = await adminSession();
    const me = await s.tenant!.tenant.me();
    save("admin", { stage: "admin", tenant_did: shortDid(s.did), org_did: shortDid(orgDid), me_keys: Object.keys(me as object).sort() });
  },

  async deploy() {
    const { s, orgDid } = await adminSession();
    const wasm = readFileSync(join(ROOT, "contract/target/wasm32-wasip2/release/keypool_contract.wasm"));
    const version = readFileSync(join(ROOT, "contract/Cargo.toml"), "utf8").match(/^version = "([^"]+)"/m)![1];
    const reg = await s.tenant!.contracts.register({ tail: CONTRACT_TAIL, version, wasm: new Uint8Array(wasm), source_hash: sha256Hex(wasm) });
    saveState({ contract: reg.name, version });
    const acl = { only: [reg.contract_id] };
    const maps: Record<string, string> = {};
    for (const tail of MAP_TAILS) {
      try {
        await s.tenant!.maps.create({ tail, visibility: "private", readers: acl, writers: acl });
        maps[tail] = "created";
      } catch (e) {
        const msg = (e as Error).message;
        if (!/already exists/i.test(msg)) {
          maps[tail] = `error: ${msg.slice(0, 160)}`;
          continue;
        }
        // Re-deploy: the map still lists the previous registration's contract id.
        // Point it at this one (docs: tips/create-kv-maps, "When you re-deploy").
        await s.tenant!.maps.update(tail, { readers: acl, writers: acl });
        maps[tail] = "updated";
      }
    }
    const init = (await s.tenant!.contracts.execute(CONTRACT_TAIL, { version, functionName: "init", input: { org_did: orgDid } })) as Record<string, unknown>;
    const initView = { ...init, admin_did: typeof init?.admin_did === "string" ? shortDid(init.admin_did) : init?.admin_did };
    save("deploy", { stage: "deploy", contract_tail: CONTRACT_TAIL, contract_id: reg.contract_id, version, wasm_sha256: sha256Hex(wasm), maps, init: initView });
  },

  async seat([email]) {
    if (!email) throw new Error("usage: spike seat <member email> (a team inbox, labelled as such in evidence)");
    const st = loadState();
    const contractId = need(st, "contract", "deploy");
    const { s, orgDid } = await adminSession();
    const member = await otpSession(email);
    const admin = new SeatAdmin(s.client, orgDid, s.nodeUrl);
    const [seat, mintMs] = await timed(() => admin.mint(`keypool-spike-seat`, 1));
    saveState({ member_did: member.did, agent_did: seat.agentDid, seat_api_key: seat.apiKey });
    await admin.assignOwner(seat.agentDid, member.did);
    const grants = seatGrants({ agentDid: seat.agentDid, contractId, upstreamHost: UPSTREAM_HOST });
    const deleg = await member.client.updateMemberDelegation(grants);
    save("seat", {
      stage: "seat",
      member_did: shortDid(member.did),
      member_label: "team test inbox (not an external user)",
      agent_did: shortDid(seat.agentDid),
      ms: { create_agent: mintMs },
      grants: grants.map((g) => ({ function: g.function, allowed_hosts: g.allowed_hosts ?? [] })),
      delegation_preserved_rows: deleg.preservedRows.length,
    });
    console.log(`seat API key saved to ${STATE} (mode 0600); it is never printed or committed`);
  },

  async pool([email]) {
    if (!email) throw new Error("usage: spike pool <owner email> (a team inbox)");
    const st = loadState();
    const script = { script_name: need(st, "contract", "deploy"), script_version: need(st, "version", "deploy") };
    const qwen = envFile(QWEN, "the Qwen key file");
    if (!qwen.QWEN_API_KEY) throw new Error(`${QWEN} has no QWEN_API_KEY`);
    const owner = await otpSession(email);
    const exec = <T>(function_name: string, input: unknown) => owner.client.executeAndDecode<T>({ ...script, function_name, input });
    const created = await exec<{ pool: string }>("create-pool", {
      name: "spike pool (team only)", upstream_host: UPSTREAM_HOST, base_path: "/compatible-mode/v1",
      models: [MODEL], max_tokens: 600, cap_req_day: 40, cap_tok_day: 60_000, cap_tok_month: 200_000,
    });
    if (!created?.pool) throw new Error(`create-pool refused: ${JSON.stringify(created).slice(0, 200)}`);
    const sealed = await exec<{ fp: string; sealed_at: number }>("seal-key", { pool: created.pool, key: qwen.QWEN_API_KEY });
    const status = await exec<{ pool: Record<string, unknown> }>("pool-status", { pool: created.pool });
    saveState({ pool: created.pool, owner_did: owner.did });
    const leaked = JSON.stringify([created, sealed, status]).includes(qwen.QWEN_API_KEY);
    save("pool", { stage: "pool", owner_did: shortDid(owner.did), pool: created.pool, fp: sealed.fp, fp_ok: status.pool.fp_ok, upstream_state: status.pool.upstream_state, key_in_any_response: leaked });
  },

  async latency([n]) {
    const runs = Math.min(30, Math.max(1, Number(n ?? 20)));
    const st = loadState();
    const request = (body: unknown) => ({
      contract_id: need(st, "contract", "deploy"), contract_version: need(st, "version", "deploy"), function_name: "chat",
      pii_did: need(st, "member_did", "seat"), input: { pool: need(st, "pool", "pool"), body },
    });
    const apiKey = need(st, "seat_api_key", "seat");
    setEnvironment("testnet");
    const baseUrl = getNodeUrl();
    const body = { model: MODEL, max_tokens: 600, messages: [{ role: "user", content: "Write about 500 tokens explaining how a shared API key with per-person allowances works." }] };
    const rows: string[] = ["run,ms,ok,upstream_status,code,tokens"];
    const okMs: number[] = [];
    for (let i = 1; i <= runs; i++) {
      const t0 = performance.now();
      let r: Record<string, unknown>;
      try {
        r = (await invoke({ apiKey, baseUrl, request: request(body), timeoutMs: 35_000 })) as Record<string, unknown>;
      } catch (e) {
        r = { ok: false, code: `invoke_error:${(e as Error).message.slice(0, 60).replace(/[,\n]/g, " ")}` };
      }
      const ms = Math.round(performance.now() - t0);
      const tok = (r.custom as Record<string, string> | undefined)?.tok ?? "";
      rows.push([i, ms, r.ok === true, r.upstream_status ?? "", r.code ?? "", tok].join(","));
      if (r.ok === true) okMs.push(ms);
      else if (i === 1) {
        // First call refused: report it (incl. which DID the contract saw) rather than burn the budget.
        console.error(`first call refused: ${JSON.stringify({ code: r.code, status: r.status, seen_caller: r.seen_caller })}`);
        break;
      }
    }
    mkdirSync(EVIDENCE, { recursive: true });
    writeFileSync(join(EVIDENCE, "spike-latency.csv"), rows.join("\n") + "\n");
    const sorted = [...okMs].sort((a, b) => a - b);
    save("latency", {
      stage: "latency", model: MODEL, runs: rows.length - 1, ok: okMs.length, cap_ms: 30_000,
      p50_ms: sorted.length ? pct(sorted, 50) : null, p95_ms: sorted.length ? pct(sorted, 95) : null,
      over_cap: okMs.filter((m) => m > 30_000).length, csv: "evidence/spike-latency.csv",
    });
  },

  async usage() {
    const { s, orgDid } = await adminSession();
    const admin = new SeatAdmin(s.client, orgDid, s.nodeUrl);
    const toMs = Date.now();
    const ev = await admin.usageEvidence(toMs - 7 * 86_400_000, toMs);
    save("usage-report", { stage: "usage", ...ev });
  },

  async flow([ownerEmail, memberEmail, flag]) {
    if (!ownerEmail || !memberEmail) throw new Error("usage: spike flow <owner email> <member email> [--keep] (team inboxes, labelled as such)");
    const keep = flag === "--keep";
    const st = loadState();
    const contract = need(st, "contract", "deploy");
    const version = need(st, "version", "deploy");
    const pool = need(st, "pool", "pool");
    const c = creds();
    const ports = await t3Ports({ adminKey: c.T3_API_KEY, orgDid: c.T3_ORG_DID, contractName: contract, contractId: contract, contractVersion: version });
    const PUBLIC = "https://keypool.local";
    const route = createRouter({ ...ports, cfg: { publicUrl: PUBLIC, sessionSecret: randomBytes(32).toString("hex"), contractId: contract, initialCredits: 1, followUpCredits: 0, maxTopUp: 10, internalDids: [] } });
    const steps: Array<{ step: string; ok: boolean; ms: number; detail?: unknown }> = [];
    const step = async <T>(name: string, f: () => Promise<T>, pass: (v: T) => boolean, detail?: (v: T) => unknown): Promise<T> => {
      const [v, ms] = await timed(f);
      steps.push({ step: name, ok: pass(v), ms, detail: detail?.(v) });
      console.log(`${pass(v) ? "PASS" : "FAIL"} ${name} (${ms} ms)`);
      return v;
    };
    const nonce = () => randomBytes(24).toString("base64url");
    const nh = (n: string) => createHash("sha256").update(n).digest("hex");
    const call = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      route(new Request(PUBLIC + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
    const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0];
    const script = { script_name: contract, script_version: version };

    const owner = await otpSession(ownerEmail);
    const on = nonce();
    await owner.client.executeAndDecode({ ...script, function_name: "owner-ticket", input: { pool, nonce_hash: nh(on) } });
    const ownerSess = await step("owner session (ticket → /api/session)", () => call("/api/session", { nonce: on }), (r) => r.status === 200);
    const ownerCookie = cookieOf(ownerSess);
    const inv = await step("invite (/api/pools/:id/invite)", async () => (await call(`/api/pools/${pool}/invite`, { seats: 2, ttl_hours: 1 }, { cookie: ownerCookie })).json() as Promise<{ url?: string }>, (j) => !!j.url);
    const code = inv.url!.split("#")[1];

    const member = await otpSession(memberEmail);
    const mn = nonce();
    await step("member claim-seat (own session)", () => member.client.executeAndDecode<{ ok: boolean; code?: string }>({ ...script, function_name: "claim-seat", input: { code, nonce_hash: nh(mn) } }), (r) => r.ok, (r) => r);
    const memSess = await step("member session", () => call("/api/session", { nonce: mn }), (r) => r.status === 200);
    const memCookie = cookieOf(memSess);
    const joined = await step("join (/api/join: mint → record → owner → bind → org edge)", async () => (await call("/api/join", { pool, label: "team test inbox" }, { cookie: memCookie })).json() as Promise<Record<string, unknown>>, (j) => j.ok === true, (j) => ({ agent: shortDid(String(j.agent_did ?? "")), error: j.error }));
    const apiKey = String(joined.api_key);
    saveState({ member_did: member.did, agent_did: String(joined.agent_did), seat_api_key: apiKey });
    await step("member edge (updateMemberDelegation, allowed_hosts)", () => member.client.updateMemberDelegation(joined.member_grants as never), () => true);
    await step("discoverCheckDelegation (both edges)", () => discoverCheckDelegation({ apiKey, baseUrl: member.nodeUrl }, { contract, pii_did: member.did, functions: ["chat"], scopes: [] }), (g) => g.authorised, (g) => ({ authorised: g.authorised, missing: g.missing }));
    await call("/api/join/confirm", { pool }, { cookie: memCookie });

    const chat = (body: unknown) => route(new Request(`${PUBLIC}/p/${pool}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body) }));
    const hello = { model: MODEL, max_tokens: 64, messages: [{ role: "user", content: "Say hello in five words." }] };
    await step("chat via proxy → 200", () => chat(hello), (r) => r.status === 200, (r) => r.status);
    await step("wrong model → 400", () => chat({ ...hello, model: "not-in-pool" }), (r) => r.status === 400, (r) => r.status);
    const fp0 = ((await (await route(new Request(`${PUBLIC}/api/pools/${pool}`, { headers: { cookie: ownerCookie } }))).json()) as { pool?: { fp?: string } }).pool?.fp;
    await call(`/api/pools/${pool}/caps`, { cap_req_day: 1 }, { cookie: ownerCookie });
    await step("over cap → 429 (refused before egress)", () => chat(hello), (r) => r.status === 429, (r) => r.status);
    await call(`/api/pools/${pool}/caps`, { cap_req_day: 40 }, { cookie: ownerCookie });
    if (keep) {
      save("flow", { stage: "flow", member_label: "team test inboxes (not external users)", owner_did: shortDid(owner.did), member_did: shortDid(member.did), pass: steps.every((s) => s.ok), kept_seat: true, steps });
      return; // seat left active for `latency`
    }
    await step("revoke (revoke-seat → deleteAgent)", () => call(`/api/pools/${pool}/revoke`, { agent_did: joined.agent_did }, { cookie: ownerCookie }), (r) => r.status === 200);
    await step("revoked seat → 401", () => chat(hello), (r) => r.status === 401, (r) => r.status);
    const fp1 = ((await (await route(new Request(`${PUBLIC}/api/pools/${pool}`, { headers: { cookie: ownerCookie } }))).json()) as { pool?: { fp?: string } }).pool?.fp;
    steps.push({ step: "fingerprint unchanged", ok: !!fp0 && fp0 === fp1, ms: 0 });
    save("flow", { stage: "flow", member_label: "team test inboxes (not external users)", owner_did: shortDid(owner.did), member_did: shortDid(member.did), pass: steps.every((s) => s.ok), steps });
  },
};

const [stage, ...rest] = process.argv.slice(2);
const run = stages[stage ?? ""];
if (!run) {
  console.error(`stages: ${Object.keys(stages).join(", ")}`);
  process.exit(2);
}
run(rest).catch((e) => {
  console.error(`spike ${stage} FAILED: ${(e as Error).message}`);
  process.exit(1);
});
