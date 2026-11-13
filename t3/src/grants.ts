// The member edge of the delegation: one grant row per function (since testnet-v1.0.11 a grant
// confers exactly one function), each scoped to the pool's single upstream host. `version_req`
// `^1` keeps a member's grant valid across compatible contract upgrades.
import type { BoundGrant } from "@terminal3/t3n-sdk";

// `chat` egresses (host-pinned); `seat-status` is read-only (GET /v1/models, the member page).
export const SEAT_FUNCTIONS = ["chat", "seat-status"] as const;

export interface SeatGrantInput {
  /** The seat agent's DID (the grantee acts for the member). */
  agentDid: string;
  /** Canonical contract id, e.g. `z:<tid>:keypool`. */
  contractId: string;
  /** The pool's one upstream host, e.g. `dashscope-intl.aliyuncs.com`. */
  upstreamHost: string;
  versionReq?: string;
  functions?: readonly string[];
}

const DID_RE = /^did:t3n:[0-9a-f]{40}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z0-9-]+$/;

export function seatGrants(i: SeatGrantInput): BoundGrant[] {
  if (!DID_RE.test(i.agentDid)) throw new Error(`seatGrants: agentDid must be did:t3n:<40 hex>, got ${i.agentDid}`);
  // Same rules as the contract's validate_host: lowercase DNS name, no IP-like labels.
  const ipLike = i.upstreamHost.split(".").some((l) => /^[0-9]+$/.test(l) || /^0x[0-9a-f]+$/.test(l));
  if (!HOST_RE.test(i.upstreamHost) || ipLike) throw new Error(`seatGrants: bad upstream host ${i.upstreamHost}`);
  if (!i.contractId) throw new Error("seatGrants: contractId required");
  const fns = i.functions ?? SEAT_FUNCTIONS;
  if (fns.length === 0 || fns.includes("*")) throw new Error("seatGrants: name each function; never '*'");
  return fns.map((fn) => ({
    grantee: i.agentDid,
    contract_id: i.contractId,
    function: fn,
    scopes: [],
    version_req: i.versionReq ?? "^1",
    // Only `chat` egresses; the read-only function gets no host.
    ...(fn === "chat" ? { allowed_hosts: [i.upstreamHost] } : {}),
  }));
}
