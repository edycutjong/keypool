// Same-origin relay to the Terminal 3 testnet node. The node answers browsers from terminal3.io
// only (CORS), so a session opened from this site goes through here. The SDK session is encrypted
// end to end between the browser and the T3 enclave, so this route relays ciphertext it cannot read;
// it never sees the owner's key or a one-time code in the clear, and it logs nothing from the body.
export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const NODE = "https://cn-api.sg.testnet.t3n.terminal3.io";
const MAX_BODY = 1024 * 1024;
const DROP_REQ = new Set(["host", "connection", "content-length", "cookie", "origin", "referer", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "x-vercel-id", "x-vercel-forwarded-for", "x-vercel-deployment-url", "forwarded"]);
const DROP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie", "access-control-allow-origin", "access-control-allow-credentials"]);

async function relay(req: Request, ctx: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await ctx.params;
  const rel = path.join("/");
  // Only the node's public API surface the SDK uses.
  if (!/^(api\/[A-Za-z0-9._\-\/]*|status)$/.test(rel) || rel.includes("..")) return new Response("not found", { status: 404 });
  const buf = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  if (buf && buf.byteLength > MAX_BODY) return new Response("too large", { status: 413 });
  const headers = new Headers();
  req.headers.forEach((v, k) => { if (!DROP_REQ.has(k.toLowerCase())) headers.set(k, v); });
  let up: Response;
  try {
    up = await fetch(`${NODE}/${rel}${new URL(req.url).search}`, { method: req.method, headers, body: buf, redirect: "manual", signal: AbortSignal.timeout(55_000) });
  } catch {
    return new Response("Terminal 3 testnet unreachable", { status: 502 });
  }
  const out = new Headers();
  up.headers.forEach((v, k) => { if (!DROP_RES.has(k.toLowerCase())) out.set(k, v); });
  out.set("cache-control", "no-store");
  return new Response(up.body, { status: up.status, headers: out });
}

export const GET = relay;
export const POST = relay;
