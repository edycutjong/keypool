// Browser → server identity without passwords or a database. The browser (no UI yet; the spike's
// `flow` stage does this with the Node client) writes a ticket into the
// contract under its OWN T3 session (claim-seat / owner-ticket / member-ticket store
// sha256(nonce) → host-stamped DID), then sends us the nonce. We redeem it with the admin session
// and learn the DID from the contract, never from the request body, then set a 12 h signed cookie.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ContractPort, ServerConfig } from "./ports.js";
import { cookies, err, json, readJson, DID_RE, POOL_RE } from "./http.js";

export const COOKIE = "kp_session";
export const SESSION_TTL_S = 12 * 3600;

export interface Claims {
  did: string;
  /** Pools this DID owns (role owner) or is enrolled in (role member) — proven by tickets. */
  owner: string[];
  member: string[];
  exp: number;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export function sign(c: Claims, secret: string): string {
  const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64u(JSON.stringify(c));
  const mac = createHmac("sha256", secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64u(mac)}`;
}

export function verify(token: string | undefined, secret: string, nowS = Math.floor(Date.now() / 1000)): Claims | null {
  if (!token) return null;
  const [head, body, mac] = token.split(".");
  if (!head || !body || !mac) return null;
  const want = createHmac("sha256", secret).update(`${head}.${body}`).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const c = JSON.parse(Buffer.from(body, "base64url").toString()) as Claims;
    if (typeof c.exp !== "number" || c.exp <= nowS || !DID_RE.test(c.did)) return null;
    return c;
  } catch {
    return null;
  }
}

export function sessionOf(req: Request, cfg: ServerConfig): Claims | null {
  return verify(cookies(req)[COOKIE], cfg.sessionSecret);
}

function setCookie(token: string): string {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_S}`;
}

const NONCE_RE = /^[A-Za-z0-9_-]{22,128}$/;

interface Redeemed {
  ok: boolean;
  did?: string;
  pool?: string | null;
  role?: "owner" | "member";
  code?: string;
}

/** POST /api/session {nonce} → redeem-ticket → cookie. Merges with a live cookie for the same DID. */
export async function postSession(req: Request, contract: ContractPort, cfg: ServerConfig): Promise<Response> {
  const body = await readJson<{ nonce?: unknown }>(req, 1024);
  if (body instanceof Response) return body;
  if (typeof body.nonce !== "string" || !NONCE_RE.test(body.nonce)) return err(400, "keypool_bad_nonce", "nonce must be 22-128 URL-safe characters.");
  const t = await contract.admin<Redeemed>("redeem-ticket", { nonce: body.nonce });
  if (!t.ok || !t.did || !DID_RE.test(t.did) || !t.role) return err(401, t.code ?? "keypool_ticket_unknown", "This sign-in ticket is unknown or expired; sign in again.");
  const prev = sessionOf(req, cfg);
  const base: Claims = prev && prev.did === t.did ? prev : { did: t.did, owner: [], member: [], exp: 0 };
  const list = t.role === "owner" ? base.owner : base.member;
  if (t.pool && POOL_RE.test(t.pool) && !list.includes(t.pool)) list.push(t.pool);
  const claims: Claims = { ...base, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S };
  return json({ ok: true, did: claims.did, owner: claims.owner, member: claims.member }, 200, { "set-cookie": setCookie(sign(claims, cfg.sessionSecret)) });
}

export function requireRole(req: Request, cfg: ServerConfig, role: "owner" | "member", pool: string): Claims | Response {
  const c = sessionOf(req, cfg);
  if (!c) return err(401, "keypool_signed_out", "Sign in first.");
  if (!POOL_RE.test(pool) || !c[role].includes(pool)) return err(403, "keypool_not_your_pool", `You are not signed in as this pool's ${role}.`);
  return c;
}
