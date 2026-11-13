// Guards for the /t3 relay (kept out of the route file: Next only allows HTTP-method exports there).
// Per-instance, best effort: a burst limiter, not a security boundary (Vercel instances do not share it).
const WINDOW_MS = 60_000;
const LIMIT = 240;
const hits = new Map<string, { n: number; t: number }>();
export function limited(ip: string, now = Date.now()): boolean {
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v.t > WINDOW_MS) hits.delete(k);
  const h = hits.get(ip);
  if (!h || now - h.t > WINDOW_MS) { hits.set(ip, { n: 1, t: now }); return false; }
  return ++h.n > LIMIT;
}

/** Browsers always say where a request came from; a request that says it is cross-site is refused. */
export function sameOrigin(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const origin = req.headers.get("origin");
  if (origin) { try { return new URL(origin).host === (req.headers.get("host") ?? new URL(req.url).host); } catch { return false; } }
  return true;
}

