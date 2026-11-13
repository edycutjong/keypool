// Same-origin relay to the Terminal 3 testnet node. The node answers browsers from terminal3.io
// only (CORS), so a session opened from this site goes through here. The SDK session is encrypted
// end to end between the browser and the T3 enclave, so this route relays ciphertext it cannot read;
// it keeps no log of bodies. Only the three paths a browser session uses are relayed, only for
// same-origin callers, with a best-effort per-IP rate limit.
import { limited, sameOrigin } from "../../../lib/relay-guard";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const NODE = "https://cn-api.sg.testnet.t3n.terminal3.io";
const MAX_BODY = 256 * 1024;
const PATHS = new Set(["api/trust-manifest", "status", "api/rpc"]);
// Forward only what a session needs; everything else (cookies, geo/IP hints, hop headers) stays here.
const KEEP_REQ = ["content-type", "accept", "accept-language", "session-id", "authorization", "user-agent"];
const DROP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "location", "upgrade"]);

async function relay(req: Request, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await ctx.params;
  if (path.some((s) => !s || s === "." || s === "..")) return new Response("not found", { status: 404 });
  const rel = path.join("/");
  if (!PATHS.has(rel)) return new Response("not found", { status: 404 });
  if (!sameOrigin(req)) return new Response("forbidden", { status: 403 });
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  if (limited(ip)) return new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return new Response("too large", { status: 413 });
  const buf = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  if (buf && buf.byteLength > MAX_BODY) return new Response("too large", { status: 413 });
  const headers = new Headers();
  for (const k of KEEP_REQ) { const v = req.headers.get(k); if (v) headers.set(k, v); }
  let up: Response;
  try {
    up = await fetch(`${NODE}/${rel}${new URL(req.url).search}`, { method: req.method, headers, body: buf, redirect: "manual", signal: AbortSignal.timeout(55_000) });
  } catch {
    return new Response("Terminal 3 testnet unreachable", { status: 502 });
  }
  const out = new Headers();
  up.headers.forEach((v, k) => { const l = k.toLowerCase(); if (!DROP_RES.has(l) && !l.startsWith("access-control-")) out.set(k, v); });
  out.set("cache-control", "no-store");
  return new Response(up.body, { status: up.status, headers: out });
}

export const GET = relay;
export const POST = relay;
