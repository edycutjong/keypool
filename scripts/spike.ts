// AC-0 spike against T3 testnet, one stage at a time:
//
//   npm run spike -- handshake        # no credentials: trust anchor + encrypted session
//   npm run spike -- admin            # tenant admin session (needs the developer key)
//   npm run spike -- deploy           # register the contract, create the kp-* maps, init
//   npm run spike -- seat <email>     # member email-OTP DID → createAgent(+initialCredits) → updateAgent(ownerDid)
//                                     #   → member's own updateMemberDelegation (allowed_hosts = upstream)
//   npm run spike -- usage            # getOrgUsageReport + getOrgActivityCountForWindow
//
// Credentials are read from ~/.config/t3/keypool.env (T3_API_KEY=, T3_DID=, optional T3_ORG_DID=),
// never from this repo. Results land in evidence/spike-*.json with DIDs truncated and no emails.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  T3nClient,
  getNodeUrl,
  loadWasmComponent,
  resolveTrustAnchor,
  setEnvironment,
} from "@terminal3/t3n-sdk";
import { openSession, seatGrants, SeatAdmin, shortDid, redactEmails, sha256Hex } from "../t3/src/index.js";

const ROOT = new URL("..", import.meta.url).pathname;
const EVIDENCE = join(ROOT, "evidence");
const CREDS = join(homedir(), ".config", "t3", "keypool.env");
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

function creds(): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(CREDS, "utf8");
  } catch {
    throw new Error(`missing ${CREDS} (claim the T3 developer key first; see the project's HUMAN-TODO)`);
  }
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  if (!out.T3_API_KEY) throw new Error(`${CREDS} has no T3_API_KEY`);
  return out;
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
    const version = "1.0.0";
    const reg = await s.tenant!.contracts.register({ tail: CONTRACT_TAIL, version, wasm: new Uint8Array(wasm), source_hash: sha256Hex(wasm) });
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
    const init = await s.tenant!.contracts.execute(CONTRACT_TAIL, { version, functionName: "init", input: { org_did: orgDid } });
    save("deploy", { stage: "deploy", contract: reg.name, contract_id: reg.contract_id, version, wasm_sha256: sha256Hex(wasm), maps, init });
  },

  async seat([email]) {
    if (!email) throw new Error("usage: spike seat <member email> (a team inbox, labelled as such in evidence)");
    const { s, orgDid } = await adminSession();
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const member = await openSession({ kind: "email", email, getOtpCode: () => rl.question(`OTP sent to the member inbox; code: `) });
    rl.close();
    const admin = new SeatAdmin(s.client, orgDid, s.nodeUrl);
    const [seat, mintMs] = await timed(() => admin.mint(`keypool-spike-seat`, 1));
    await admin.assignOwner(seat.agentDid, member.did);
    const contractId = `z:${s.did.replace(/^did:t3n:/, "")}:${CONTRACT_TAIL}`;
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
    console.log("seat API key printed once (store it in ~/.config/t3/, never in the repo):", seat.apiKey);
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
