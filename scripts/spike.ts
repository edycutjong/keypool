// AC-0 spike against T3 testnet, one stage at a time:
//
//   npm run spike -- handshake        # no credentials: trust anchor + encrypted session
//   npm run spike -- admin            # tenant admin session (needs the developer key)
//   npm run spike -- deploy           # register the contract, create the kp-* maps, init
//   npm run spike -- seat <email>     # member email-OTP DID → createAgent(+initialCredits) → updateAgent(ownerDid)
//                                     #   → member's own updateMemberDelegation (allowed_hosts = upstream)
//   npm run spike -- pool <email>     # owner email-OTP session → create-pool → seal-key (Qwen key from ~/.config/qwen) → pool-status
//   npm run spike -- latency [n]      # n (default 20, max 30) `invoke` chat calls with the seat key → p50/p95 vs the 30 s cap
//                                     #   (needs a seat bound to the pool: the contract's bind-seat lands with enrollment)
//   npm run spike -- usage            # getOrgUsageReport + getOrgActivityCountForWindow
//
// Credentials are read from ~/.config/t3/keypool.env (T3_API_KEY=, T3_DID=, optional T3_ORG_DID=),
// never from this repo. Spike state that must persist between stages (contract name and version,
// pool id, the seat's DIDs and its one-time API key) goes to ~/.config/t3/keypool-spike.json, mode
// 0600, never into the repo. Results land in evidence/ with DIDs truncated and no emails.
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
import { openSession, seatGrants, SeatAdmin, shortDid, redactEmails, sha256Hex } from "../t3/src/index.js";

const ROOT = new URL("..", import.meta.url).pathname;
const EVIDENCE = join(ROOT, "evidence");
const CREDS = join(homedir(), ".config", "t3", "keypool.env");
const STATE = join(homedir(), ".config", "t3", "keypool-spike.json");
const QWEN = join(homedir(), ".config", "qwen", "qwen.env");
const MODEL = "qwen3.8-flash";
const CONTRACT_TAIL = "keypool";
const MAP_TAILS = ["kp-config", "kp-keys", "kp-pools", "kp-seats", "kp-invites", "kp-tickets", "kp-enroll"];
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
  const c = envFile(CREDS, "claim the T3 developer key first; see the project's HUMAN-TODO");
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
        maps[tail] = `error: ${(e as Error).message.slice(0, 160)}`;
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
