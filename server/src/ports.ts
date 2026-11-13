import type { ReportEvidence } from "../../t3/src/evidence.js";
import type { ReportCheck } from "../../t3/src/verify.js";

// The two things the API needs from T3, as interfaces so every route is tested offline against a
// fake and runs on testnet against `t3Ports` (t3ports.ts) unchanged.

/** Calls into the Keypool contract. */
export interface ContractPort {
  /** Execute under the org admin's session (relays carry `acting_did` from a verified session). */
  admin<T = Record<string, unknown>>(fn: string, input: Record<string, unknown>): Promise<T>;
  /** Stateless `invoke` with a seat API key; `piiDid` = the member the agent acts for. */
  seat<T = Record<string, unknown>>(apiKey: string, fn: string, input: Record<string, unknown>, piiDid?: string): Promise<T>;
}

export interface MintedSeat {
  agentDid: string;
  /** Shown to the member once; the API never stores it. */
  apiKey: string;
  keyId: string;
}

/** Org-admin operations on seat agents, plus the org usage reads. */
export interface OrgPort {
  whoami(apiKey: string): Promise<{ did: string; owner: string | null }>;
  mint(name: string, initialCredits?: number): Promise<MintedSeat>;
  assignOwner(agentDid: string, memberDid: string): Promise<void>;
  topUp(agentDid: string, amount: number): Promise<number>;
  /** `deleteAgent`: the agent's key stops authenticating. */
  revoke(agentDid: string): Promise<void>;
  /** The org edge of the delegation (`addDelegationGrants`, never a full replace). */
  addOrgEdge(agentDid: string): Promise<void>;
  usageEvidence(fromMs: number, toMs: number): Promise<UsageEvidence>;
  poolActivity(pool: string, fromMs: number, toMs: number): Promise<ActivityEntry[]>;
}

/** T3's signed org usage report for a window (see t3/src/evidence.ts) + the activity count. */
export type UsageEvidence = ReportEvidence & { activity_count: number; check: ReportCheck };

export interface ActivityEntry {
  custom?: Record<string, string> | null;
  [k: string]: unknown;
}

export interface ServerConfig {
  /** Public origin of the app, e.g. https://keypool.vercel.app (no trailing slash). */
  publicUrl: string;
  /** HMAC secret for session cookies (≥ 32 bytes). */
  sessionSecret: string;
  /** Canonical contract id the member edge names, e.g. `z:<tid>:keypool`. */
  contractId: string;
  /** Credits minted with the agent (sized to about one day of use once credits per call are measured on testnet). */
  initialCredits: number;
  /** Credits funded after the agent is recorded (the rest of the horizon); 0 = none. */
  followUpCredits: number;
  /** Largest single owner top-up. */
  maxTopUp: number;
  /** Team / test DIDs excluded from every traction count. */
  internalDids: readonly string[];
}
