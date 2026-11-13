// Owner actions, relayed under the admin session with `acting_did` = the cookie's DID. The API
// checks the cookie owns the pool; the contract re-checks `acting_did` = pool.owner_did (I5).
// Revoke and re-issue delete the T3 agent FIRST (its key stops authenticating at once), then mark
// the contract seat; both contract calls are idempotent, so a crash in between is retried safely.
import { randomBytes } from "node:crypto";
import type { ContractPort, OrgPort, ServerConfig } from "./ports.js";
import { err, json, readJson, DID_RE } from "./http.js";
import { requireRole } from "./session.js";

type Act = "revoke" | "reissue" | "kill" | "unkill" | "caps" | "invite" | "topup";

async function ownerBody(req: Request, cfg: ServerConfig, pool: string) {
  const who = requireRole(req, cfg, "owner", pool);
  if (who instanceof Response) return who;
  const body = await readJson<Record<string, unknown>>(req, 4096);
  if (body instanceof Response) return body;
  return { owner: who.did, body };
}

function isDeleted(e: unknown): boolean {
  return /not.?found|unknown agent|deleted|404/i.test(String((e as Error)?.message ?? e));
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
  } catch (e) {
    activityError = (e as Error).message.slice(0, 120);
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
      try {
        await org.revoke(agent);
      } catch (e) {
        if (!isDeleted(e)) throw e;
      }
      const out = await contract.admin<{ delete_agents?: string[] }>(act === "revoke" ? "revoke-seat" : "reissue-seat", { ...base, agent_did: agent });
      // A revoke that lands mid re-mint names the freshly minted, never-delivered agent too.
      for (const extra of out.delete_agents ?? []) {
        try {
          await org.revoke(extra);
        } catch (e) {
          if (!isDeleted(e)) throw e;
        }
      }
      return json(out);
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
