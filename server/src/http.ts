// Small Web-standard helpers shared by the routes.
import type { OpenAIError } from "../../t3/src/errors.js";

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export function openaiError(e: OpenAIError): Response {
  return json(e.body, e.status, e.headers);
}

export function err(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 429 ? "rate_limit_error" : status < 500 ? "invalid_request_error" : "api_error";
  return json({ error: { message, type, code } }, status, headers);
}

export function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* a malformed cookie is ignored, never a 500 */
    }
  }
  return out;
}

/**
 * Read a JSON body with a byte cap. Cookie-authenticated POSTs must send `application/json`: a
 * cross-site form cannot set that without a CORS preflight, which closes the CSRF hole SameSite
 * leaves open on top-level POST navigations.
 */
export async function readJson<T>(req: Request, maxBytes: number, requireJsonType = true): Promise<T | Response> {
  if (requireJsonType && !(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return err(415, "keypool_json_required", "Send the body as application/json.");
  }
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > maxBytes) return err(413, "keypool_request_too_large", `The request body exceeds ${maxBytes} bytes.`);
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.byteLength > maxBytes) return err(413, "keypool_request_too_large", `The request body exceeds ${maxBytes} bytes.`);
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  } catch {
    return err(400, "keypool_bad_json", "The request body is not valid JSON.");
  }
}

export const DID_RE = /^did:t3n:[0-9a-f]{40}$/;
export const POOL_RE = /^[0-9a-f]{16}$/;

/** T3's "this agent is already gone" in any of its observed shapes (retry-safe deletes). */
export function isDeleted(e: unknown): boolean {
  const status = (e as { status?: number })?.status;
  // Narrow on purpose: "agent not deleted: permission denied" must NOT count as gone, and neither
  // may "contract not found" / "route not found" (a2a r03): the message must name the agent.
  const msg = String((e as Error)?.message ?? e);
  // A 404 counts only when its message does not name some other missing thing (a contract, route,
  // path, endpoint or org 404 is a fault, not a finished delete).
  if (status === 404) return !/\b(contract|route|path|endpoint|org(?:anization)?)\b/i.test(msg);
  return /\b(unknown agent|agent (?:did:\S+ )?(?:not found|does not exist|already deleted)|agent already deleted)\b/i.test(msg);
}
