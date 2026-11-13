// Owner actions, relayed under the admin session with `acting_did` = the cookie's DID. The API
// checks the cookie owns the pool; the contract re-checks `acting_did` = pool.owner_did (I5).
// Revoke and re-issue both mark the contract seat FIRST (the contract refuses that seat from then
// on, even if the T3 delete after it fails), then delete the T3 agent. A failed delete is reported
// to the owner as a retry: both contract calls are idempotent, so repeating the action finishes it.
// Re-issue also checks the seat budget before anything is revoked, and the contract keeps the old
// agent listed for deletion until the member's next join. (a2a r03: deleting first meant a failed
// delete left the contract seat active.)
import { randomBytes } from "node:crypto";
import type { ContractPort, OrgPort, ServerConfig } from "./ports.js";
import { err, isDeleted, json, readJson, DID_RE } from "./http.js";
import { requireRole } from "./session.js";

type Act = "revoke" | "reissue" | "kill" | "unkill" | "caps" | "invite" | "topup";

async function ownerBody(req: Request, cfg: ServerConfig, pool: string) {
  const who = requireRole(req, cfg, "owner", pool);
  if (who instanceof Response) return who;
  const body = await readJson<Record<string, unknown>>(req, 4096);
  if (body instanceof Response) return body;
  return { owner: who.did, body };
}

/** Delete every agent (already-gone counts as done). Runs after the contract has revoked the seat,
 * so a failure is not a security gap: it returns a 502 that tells the owner to repeat the action. */
async function deleteAll(org: OrgPort, agents: readonly string[]): Promise<Response | null> {
  let failed = 0;
  for (const a of agents) {
    try {
      await org.revoke(a);
    } catch (e) {
      if (!isDeleted(e)) failed++;
    }
  }
  return failed === 0
    ? null
    : err(502, "keypool_delete_pending", "The seat is revoked in the contract and can no longer make calls, but deleting its Terminal 3 agent failed. Repeat the action to finish.");
}

/** GET /api/pools/:id → pool-status + the pool's activity rows grouped by seat (last 7 days). */
export async function getPool(req: Request, pool: string, contract: ContractPort, org: OrgPort, cfg: ServerConfig, now = Date.now()): Promise<Response> {
  const who = requireRole(req, cfg, "owner", pool);
  if (who instanceof Response) return who;
  const status = await contract.admin<Record<string, unknown>>("pool-status", { pool, acting_did: who.did });
  let activity: Record<string, number> = {};
  let activityError: string | null = null;
  try {
    const rows = await org.poolActivity(pool, now - 7 * 86_400_000, now);
    activity = rows.reduce<Record<string, number>>((acc, r) => {
      const seat = r.custom?.seat ?? "?";
      acc[seat] = (acc[seat] ?? 0) + 1;
      return acc;
    }, {});
  } catch {
    // A stable message: raw SDK error text is not shown (it can quote request details).
    activityError = "Terminal 3 activity log unavailable right now";
  }
  return json({ ...status, activity_7d_by_seat: activity, activity_error: activityError }, 200, { "cache-control": "no-store" });
}

/** POST /api/pools/:id/<act> */
export async function postOwner(req: Request, pool: string, act: Act, contract: ContractPort, org: OrgPort, cfg: ServerConfig): Promise<Response> {
  const r = await ownerBody(req, cfg, pool);
  if (r instanceof Response) return r;
  const { owner, body } = r;
  const base = { pool, acting_did: owner };
  const agent = typeof body.agent_did === "string" ? body.agent_did : "";

  switch (act) {
    case "revoke":
    case "reissue": {
      if (!DID_RE.test(agent)) return err(400, "keypool_bad_agent", "agent_did must be a seat agent DID.");
      // Ownership of the seat is checked by the contract; check it BEFORE deleting anything, via
      // pool-status (the seat must be listed in this owner's pool).
      const st = await contract.admin<{ seats?: Array<{ agent_did: string }> }>("pool-status", base);
      if (!st.seats?.some((s) => s.agent_did === agent)) return err(404, "keypool_unknown_seat", "That seat is not in this pool.");
      if (act === "revoke") {
        // The contract seat first: from here the contract refuses it whatever happens to the delete.
        const out = await contract.admin<{ delete_agents?: string[] }>("revoke-seat", { ...base, agent_did: agent });
        // A revoke that lands mid re-mint names the freshly minted, never-delivered agent too.
        const pending = await deleteAll(org, [...new Set([agent, ...(out.delete_agents ?? [])])]);
        return pending ? pending : json(out);
      }
      // Re-issue: the contract first, because it checks the seat budget BEFORE anything is revoked
      // (a refused re-issue leaves the member's seat working); it marks the seat revoked, so the
      // contract refuses that key even before the agent is deleted. Both steps are idempotent.
      const out = await contract.admin<{ ok: boolean; status?: number; code?: string; message?: string; delete_agents?: string[] }>("reissue-seat", { ...base, agent_did: agent });
      if (!out.ok) return err(out.status ?? 409, out.code ?? "keypool_reissue_refused", out.message ?? "Re-issue refused.");
      const pending = await deleteAll(org, [...new Set([agent, ...(out.delete_agents ?? [])])]);
      return pending ? pending : json(out);
    }
    case "kill":
      return json(await contract.admin("kill-pool", base));
    case "unkill":
      return json(await contract.admin("unkill-pool", base));
    case "caps": {
      const allowed = ["cap_req_day", "cap_tok_day", "cap_tok_month", "max_tokens", "models"];
      const caps = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
      return json(await contract.admin("set-caps", { ...base, ...caps }));
    }
    case "invite": {
      // A 128-bit random code; the contract stores only its sha256. Shown to the owner once.
      const code = randomBytes(16).toString("base64url");
      const seats = typeof body.seats === "number" ? body.seats : undefined;
      const ttl = typeof body.ttl_hours === "number" ? body.ttl_hours : undefined;
      const out = await contract.admin<Record<string, unknown>>("open-invite", { ...base, code, seats, ttl_hours: ttl });
      return json({ ...out, url: `${cfg.publicUrl}/join/${pool}#${code}` }, 200, { "cache-control": "no-store" });
    }
    case "topup": {
      if (!DID_RE.test(agent)) return err(400, "keypool_bad_agent", "agent_did must be a seat agent DID.");
      const amount = body.amount;
      if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0 || amount > cfg.maxTopUp)
        return err(400, "keypool_bad_amount", `amount must be a whole number of credits, 1-${cfg.maxTopUp}.`);
      // The contract records the top-up against the pool's ledger first (refusing past the cap, and
      // for any seat that is not active in this pool), then the org funds the agent.
      const noted = await contract.admin<{ ok: boolean; status?: number; code?: string; message?: string }>("note-topup", { ...base, agent_did: agent, amount });
      if (!noted.ok) return err(noted.status ?? 409, noted.code ?? "keypool_topup_limit", noted.message ?? "Top-up refused.");
      const seq = await org.topUp(agent, amount);
      return json({ ok: true, seq_no: seq });
    }
  }
}
