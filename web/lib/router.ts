// One lazily-built router for every /api and /p route. A failed T3 handshake is not cached, so the
// next request retries instead of pinning the instance to an error.
import { createRouter } from "../../server/src/index";
import { t3Ports } from "../../server/src/t3ports";
import { publicConfig, resolve } from "./config";

type Route = (req: Request) => Promise<Response>;
let built: Promise<Route> | null = null;

const jsonErr = (status: number, code: string, message: string) =>
  new Response(JSON.stringify({ error: { code, message } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });


export async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/api/config" && req.method === "GET") {
    return new Response(JSON.stringify(publicConfig()), { headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } });
  }
  const r = resolve();
  if (!r) return jsonErr(503, "keypool_not_configured", "This deployment has no T3 developer key yet, so the API is off. Pages that need no key still work.");
  if (!built) {
    built = t3Ports(r.t3).then(({ contract, org }) => createRouter({ contract, org, cfg: r.cfg, log: (m) => console.error(m) }));
    built.catch(() => (built = null));
  }
  try {
    return await (await built)(req);
  } catch (e) {
    // Name and message only, for the server log; the caller still gets the fixed text below.
    console.error("t3 session failed:", e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : "unknown error");
    return jsonErr(502, "keypool_t3_unreachable", "Could not reach Terminal 3 testnet; try again in a moment.");
  }
}
