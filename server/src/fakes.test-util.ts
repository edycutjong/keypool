// Test doubles for the two ports: every call is recorded in order, so tests assert sequencing
// (e.g. revoke-seat BEFORE deleteAgent) as well as results.
import type { ContractPort, MintedSeat, OrgPort, ServerConfig } from "./ports.js";
import { sign } from "./session.js";

export const POOL = "0123456789abcdef";
export const OTHER_POOL = "fedcba9876543210";
export const OWNER = "did:t3n:" + "01".repeat(20);
export const MEMBER = "did:t3n:" + "02".repeat(20);
export const AGENT = "did:t3n:" + "a1".repeat(20);
export const SEAT_KEY = "t3n_key_0123456789abcdef.s3cretS3cretS3cret"; // synthetic test fixture, not a key. gitleaks:allow

export const cfg: ServerConfig = {
  publicUrl: "https://keypool.example",
  sessionSecret: "x".repeat(40),
  contractId: "z:" + "f".repeat(40) + ":keypool",
  initialCredits: 5,
  followUpCredits: 65,
  maxTopUp: 500,
  internalDids: [],
};

export type Call = [string, ...unknown[]];

export class FakeContract implements ContractPort {
  calls: Call[] = [];
  replies: Record<string, unknown | ((input: Record<string, unknown>) => unknown)> = {};
  seatReply: unknown | Error | ((input: Record<string, unknown>) => unknown | Promise<unknown>) = null;

  constructor(private readonly log: Call[] = []) {}

  async admin<T>(fn: string, input: Record<string, unknown>): Promise<T> {
    this.calls.push([`admin:${fn}`, input]);
    this.log.push([`admin:${fn}`, input]);
    const r = this.replies[fn];
    if (r instanceof Error) throw r;
    return (typeof r === "function" ? (r as (i: Record<string, unknown>) => unknown)(input) : r ?? { ok: true }) as T;
  }

  async seat<T>(apiKey: string, fn: string, input: Record<string, unknown>, piiDid?: string): Promise<T> {
    this.calls.push([`seat:${fn}`, { apiKey, input, piiDid }]);
    const r = this.seatReply;
    if (r instanceof Error) throw r;
    return (typeof r === "function" ? await (r as (i: Record<string, unknown>) => unknown)(input) : r) as T;
  }
}

export class FakeOrg implements OrgPort {
  calls: Call[] = [];
  whoamiReply: { did: string; owner: string | null } | Error = { did: AGENT, owner: MEMBER };
  revokeError: Error | null = null;

  constructor(private readonly log: Call[] = []) {}

  private rec(...c: Call) {
    this.calls.push(c);
    this.log.push(c);
  }
  async whoami(apiKey: string) {
    this.rec("whoami", apiKey.slice(0, 24));
    if (this.whoamiReply instanceof Error) throw this.whoamiReply;
    return this.whoamiReply;
  }
  async mint(name: string, credits?: number): Promise<MintedSeat> {
    this.rec("mint", name, credits);
    return { agentDid: AGENT, apiKey: SEAT_KEY, keyId: "0123456789abcdef" };
  }
  async assignOwner(agent: string, member: string) {
    this.rec("assignOwner", agent, member);
  }
  async topUp(agent: string, amount: number) {
    this.rec("topUp", agent, amount);
    return 7;
  }
  async revoke(agent: string) {
    this.rec("revoke", agent);
    if (this.revokeError) throw this.revokeError;
  }
  async addOrgEdge(agent: string) {
    this.rec("addOrgEdge", agent);
  }
  async usageEvidence(from: number, to: number) {
    this.rec("usageEvidence", from, to);
    return { window: { from_ms: from, to_ms: to }, report_id: "r1", report_sha256: "ab".repeat(32), report: {}, redacted: false, signature: "sig", truncated: false, activity_count: 3,
      check: { hash_alg: "sha256" as const, hash_ok: true, sig_ok: true, sig_scheme: "digest" as const, recovered: "0xab", node_id: "0xab", pub_key_matches: true, note: "" } };
  }
  async poolActivity(pool: string) {
    this.rec("poolActivity", pool);
    return [{ custom: { pool, seat: "0" } }, { custom: { pool, seat: "0" } }, { custom: { pool, seat: "1" } }];
  }
}

export function cookieFor(did: string, owner: string[] = [], member: string[] = [], expIn = 3600): string {
  return `kp_session=${sign({ did, owner, member, exp: Math.floor(Date.now() / 1000) + expIn }, cfg.sessionSecret)}`;
}

export function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://keypool.example${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}
