// POST /api/join: a signed-in member with an enrollment gets their seat.
//   begin-join (refuses replays; names agents to clean up) → deleteAgent(stale) → createAgent with
//   one day of credits → record-agent → fundAgent (only if follow-up credits > 0; off by default) → updateAgent ownerDid →
//   org edge (addDelegationGrants) → bind-seat → { agentDid, apiKey (once), keyId, … }.
// The org edge goes BEFORE bind-seat: a failure there leaves the enrollment `minting` (restartable
// after 2 min, the agent listed for deletion) instead of `bound` and undelivered, which would spend
// the member's one free re-mint. If bind-seat itself refuses (e.g. the owner revoked meanwhile), the
// fresh agent is deleted at once.
// The member's browser then signs the member edge (`updateMemberDelegation`, allowed_hosts = the
// pool's one upstream host) — only their own session can write a grant in their name.
import type { ContractPort, OrgPort, ServerConfig } from "./ports.js";
import { err, isDeleted, json, readJson, POOL_RE } from "./http.js";
import { requireRole } from "./session.js";
import { seatGrants } from "../../t3/src/grants.js";

interface Refusal {
  ok: false;
  status: number;
  code: string;
  message?: string;
}

interface BeginJoin {
  ok: true;
  seat_name: string;
  delete_agents: string[];
  replaces: string | null;
}

/**
 * The owner's label for a seat: a name the member types (until `getProvenEmail` is verified on
 * testnet). Anything that looks like an email is masked to `r***@gmail.com`, so an
 * unmasked address is never stored.
 */
export function seatLabel(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const at = s.lastIndexOf("@");
  // `[...s][0]` is the first code point: `s[0]` would split an emoji into a lone surrogate, which
  // the contract's JSON parser rejects.
  return utf8Cut(at >= 1 ? `${[...s][0]}***${s.slice(at)}` : s, at >= 1 ? 64 : 48);
}

/** Cut to at most `max` UTF-8 bytes without splitting a character (the contract counts bytes). */
export function utf8Cut(s: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of s) {
    if (/^[\ud800-\udfff]$/.test(ch)) continue; // drop unpaired surrogates
    const b = Buffer.byteLength(ch);
    if (n + b > max) break;
    out += ch;
    n += b;
  }
  return out;
}

export async function postJoin(req: Request, contract: ContractPort, org: OrgPort, cfg: ServerConfig): Promise<Response> {
  const body = await readJson<{ pool?: unknown; label?: unknown }>(req, 2048);
  if (body instanceof Response) return body;
  const pool = typeof body.pool === "string" ? body.pool : "";
  const who = requireRole(req, cfg, "member", pool);
  if (who instanceof Response) return who;
  const member = who.did;

  const begin = await contract.admin<BeginJoin | Refusal>("begin-join", { pool, acting_did: member });
  if (!begin.ok) return err(begin.status, begin.code, begin.message ?? begin.code);
  // A crashed or undelivered earlier attempt: its agent must stop working before a new one exists.
  // Any delete failure stops here; the contract keeps listing the agent until record-agent.
  for (const stale of begin.delete_agents) {
    try {
      await org.revoke(stale);
    } catch (e) {
      if (!isDeleted(e)) throw e;
    }
  }
  // Read what the member needs BEFORE minting: nothing after bind-seat may fail and lose the key.
  const status = await contract.admin<{ pool: { upstream_host: string; models: string[] } }>("seat-status", { pool, acting_did: member });
  const upstreamHost = status.pool.upstream_host;
  const seat = await org.mint(begin.seat_name, cfg.initialCredits);
  try {
    await contract.admin("record-agent", { pool, acting_did: member, agent_did: seat.agentDid });
    if (cfg.followUpCredits > 0) await org.topUp(seat.agentDid, cfg.followUpCredits);
    await org.assignOwner(seat.agentDid, member);
    await org.addOrgEdge(seat.agentDid);
    await contract.admin("bind-seat", { pool, acting_did: member, agent_did: seat.agentDid, member_label: seatLabel(body.label), key_id: seat.keyId });
  } catch (e) {
    // e.g. the owner revoked meanwhile, so record-agent or bind-seat refuses: never leave a
    // funded, unbound agent behind. (A crash here is covered by the contract's pending deletes
    // once record-agent has run.)
    await org.revoke(seat.agentDid).catch(() => undefined);
    throw e;
  }
  return json(
    {
      ok: true,
      agent_did: seat.agentDid,
      api_key: seat.apiKey,
      key_id: seat.keyId,
      base_url: `${cfg.publicUrl}/p/${pool}/v1`,
      models: status.pool.models,
      upstream_host: upstreamHost,
      // What the member's browser signs next (the member edge).
      member_grants: seatGrants({ agentDid: seat.agentDid, contractId: cfg.contractId, upstreamHost }),
      replaces: begin.replaces,
    },
    200,
    { "cache-control": "no-store" },
  );
}

/** POST /api/join/confirm: the member has the key (copied the snippet). */
export async function postJoinConfirm(req: Request, contract: ContractPort, cfg: ServerConfig): Promise<Response> {
  const body = await readJson<{ pool?: unknown }>(req, 1024);
  if (body instanceof Response) return body;
  const pool = typeof body.pool === "string" && POOL_RE.test(body.pool) ? body.pool : "";
  const who = requireRole(req, cfg, "member", pool);
  if (who instanceof Response) return who;
  await contract.admin("confirm-delivery", { pool, acting_did: who.did });
  return json({ ok: true });
}
