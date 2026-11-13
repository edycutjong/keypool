// The usage report behind /traction: T3's signed org usage report + activity count for a window,
// joined with the contract's seat export. Keypool's own figures leave only as counts (no labels);
// T3's signed report is included as T3 signed it, with emails redacted if any appear.
// Internal (team / test) DIDs are excluded from Keypool's own seat counts; T3's signed report and
// activity count are org-wide and include them (the response says so).
import type { ContractPort, OrgPort, ServerConfig, UsageEvidence } from "./ports.js";
import { err, json } from "./http.js";

export interface SeatRow {
  pool: string;
  idx: number;
  agent_did: string;
  member_did: string;
  status: "active" | "revoked";
  created_at: number;
  replaces: string | null;
  replaced_by: string | null;
  calls_ok: number;
  days_active: number;
  last_day: number | null;
  tok_total: number;
}

export interface Traction {
  /** Distinct external member DIDs with a seat (registered). */
  registered: number;
  /** … with ≥ 1 successful completion (the headline). */
  active: number;
  /** … active on ≥ 2 distinct UTC days. */
  repeat: number;
  /** … whose last successful call was within the 7 days before `now`. */
  active_7d: number;
  calls_ok: number;
  pools_with_active_members: number;
  internal_excluded: number;
}

const DAY = 86_400;

/**
 * Members are counted once across all their seats (a re-issued seat carries the same member DID).
 * `days_active` is per seat; a member's repeat status uses the max over their seats (a lower
 * bound — re-issue resets the per-seat day count, never inflates it).
 */
export function summarise(seats: readonly SeatRow[], internal: readonly string[], nowS: number): Traction {
  const skip = new Set(internal);
  const byMember = new Map<string, { calls: number; days: number; last: number | null; pools: Set<string> }>();
  let excluded = 0;
  for (const s of seats) {
    if (skip.has(s.member_did) || skip.has(s.agent_did)) {
      excluded++;
      continue;
    }
    const m = byMember.get(s.member_did) ?? { calls: 0, days: 0, last: null, pools: new Set<string>() };
    m.calls += s.calls_ok;
    m.days = Math.max(m.days, s.days_active);
    if (s.last_day != null) m.last = Math.max(m.last ?? 0, s.last_day);
    if (s.calls_ok > 0) m.pools.add(s.pool);
    byMember.set(s.member_did, m);
  }
  const today = Math.floor(nowS / DAY);
  const all = [...byMember.values()];
  const active = all.filter((m) => m.calls > 0);
  return {
    registered: byMember.size,
    active: active.length,
    repeat: active.filter((m) => m.days >= 2).length,
    active_7d: active.filter((m) => m.last != null && today - m.last < 7).length,
    calls_ok: all.reduce((n, m) => n + m.calls, 0),
    pools_with_active_members: new Set(active.flatMap((m) => [...m.pools])).size,
    internal_excluded: excluded,
  };
}

// The public report must not turn every request into an admin contract call or a T3 report fetch:
// per contract port (so two routers never share data), seat-export is cached 60 s and usage
// evidence per minute-rounded window (the last 16 windows).
interface Cache {
  exp?: { at: number; v: { seats: SeatRow[]; version: string } };
  usage: Map<string, { at: number; v: UsageEvidence | { error: string } }>;
}
const caches = new WeakMap<ContractPort, Cache>();
const TTL_MS = 60_000;

function cacheFor(contract: ContractPort): Cache {
  let c = caches.get(contract);
  if (!c) caches.set(contract, (c = { usage: new Map() }));
  return c;
}

async function cachedExport(contract: ContractPort, nowMs: number) {
  const c = cacheFor(contract);
  if (c.exp && nowMs - c.exp.at < TTL_MS) return c.exp.v;
  const v = await contract.admin<{ seats: SeatRow[]; version: string }>("seat-export", {});
  c.exp = { at: nowMs, v };
  return v;
}

async function cachedUsage(contract: ContractPort, org: OrgPort, from: number, to: number, nowMs: number) {
  const c = cacheFor(contract);
  const k = `${from}-${to}`;
  const hit = c.usage.get(k);
  if (hit && nowMs - hit.at < TTL_MS) return hit.v;
  const v = await org.usageEvidence(from, to).catch((): { error: string } => ({ error: "T3 usage report unavailable right now" }));
  c.usage.set(k, { at: nowMs, v });
  if (c.usage.size > 16) c.usage.delete(c.usage.keys().next().value as string);
  return v;
}

/** GET /api/report?from&to (public): org-wide aggregates only. */
export async function getReport(req: Request, contract: ContractPort, org: OrgPort, cfg: ServerConfig, nowMs = Date.now()): Promise<Response> {
  const u = new URL(req.url);
  const MIN = 60_000;
  const to = Math.floor(Number(u.searchParams.get("to") ?? nowMs) / MIN) * MIN;
  const from = Math.floor(Number(u.searchParams.get("from") ?? to - 7 * DAY * 1000) / MIN) * MIN;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > 31 * DAY * 1000)
    return err(400, "keypool_bad_window", "from/to must be epoch ms, from < to, window ≤ 31 days.");
  const [exp, usage] = await Promise.all([
    cachedExport(contract, nowMs),
    cachedUsage(contract, org, from, to, nowMs),
  ]);
  return json(
    {
      window: { from_ms: from, to_ms: to },
      traction: summarise(exp.seats, cfg.internalDids, Math.floor(nowMs / 1000)),
      t3: usage,
      contract_version: exp.version,
      network: "T3 testnet",
      note: "t3.check reports whether the report bytes hash to payload_hash and whether the signature recovers node_id (sig_ok is null if the signature encoding is not recognised); whether node_id belongs to the T3 node set is not checked here. traction excludes internal DIDs; T3's report and activity_count are org-wide and include them.",
    },
    200,
    { "cache-control": "public, max-age=60" },
  );
}
