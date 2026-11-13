// The OpenAI-compatible surface a member points their client at:
//   base URL = <publicUrl>/p/<pool>/v1   ·   API key = their seat key (t3n_key_…)
// POST chat/completions → whoami → invoke `chat` (the contract checks caps, reads the sealed key,
// makes the upstream call, settles) → the provider's JSON. Non-streaming only: `stream: true` gets
// the finished reply re-emitted as one SSE chunk + [DONE], flagged `x-keypool-streaming: emulated`.
//
// The seat key passes through here in transit (stated in the README); it is never logged or
// stored. The upstream provider key never reaches this server: it lives only in the contract.
import { createHash } from "node:crypto";
import { InvokeError } from "@terminal3/t3n-sdk";
import { mapDeny, mapInvokeError, type ContractDeny } from "../../t3/src/errors.js";
import type { ContractPort, OrgPort } from "./ports.js";
import { err, json, openaiError, readJson, POOL_RE } from "./http.js";

/** Contract cap is 256 KiB of request body; allow a little JSON framing on top. */
export const MAX_BODY = 256 * 1024;
const KEY_RE = /^t3n_key_[A-Za-z0-9]{8,64}\.[A-Za-z0-9_\-+/=]{8,256}$/;
const WHOAMI_TTL_MS = 5 * 60_000;

type Whoami = { did: string; owner: string | null };

interface ChatEnvelope {
  ok: boolean;
  status?: number;
  code?: string;
  message?: string;
  reset_ms?: number | null;
  upstream_status?: number;
  body?: unknown;
  custom?: Record<string, string>;
}

export class Proxy {
  /** One call in flight per seat key (per instance; best-effort, never a security boundary). */
  private readonly inflight = new Set<string>();
  private readonly who = new Map<string, { v: Whoami; at: number }>();
  /** Keys that failed to resolve, for 10 s: a stream of junk keys costs one T3 round trip each, once. */
  private readonly bad = new Map<string, number>();

  constructor(
    private readonly contract: ContractPort,
    private readonly org: OrgPort,
    private readonly now: () => number = Date.now,
  ) {}

  private bearer(req: Request): string | Response {
    const h = req.headers.get("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m || !KEY_RE.test(m[1])) return err(401, "keypool_missing_key", "Set your API key to your Keypool seat key (it starts with t3n_key_).");
    return m[1];
  }

  /** Caches and the in-flight lock are keyed by a hash of the WHOLE key: someone who knows only the
   * (loggable) key id cannot occupy a seat's lock or evict its cache entry with a junk secret. */
  private static keyId(apiKey: string): string {
    return createHash("sha256").update(apiKey).digest("hex");
  }

  private async whoami(apiKey: string): Promise<Whoami> {
    const id = Proxy.keyId(apiKey);
    const hit = this.who.get(id);
    if (hit && this.now() - hit.at < WHOAMI_TTL_MS) return hit.v;
    const badAt = this.bad.get(id);
    if (badAt !== undefined && this.now() - badAt < 10_000) throw new InvokeError("seat key does not resolve", 401);
    let v: Whoami;
    try {
      v = await this.org.whoami(apiKey);
    } catch (e) {
      // A deleted (revoked) agent's key no longer resolves: answer 401, never 502.
      if (e instanceof InvokeError && (e.status === 401 || e.status === 403 || e.status === 404)) {
        this.bad.set(id, this.now());
        if (this.bad.size > 10_000) this.bad.clear();
        throw new InvokeError("seat key does not resolve", 401);
      }
      throw e;
    }
    this.who.set(id, { v, at: this.now() });
    return v;
  }

  /** Revocation must not be masked by the whoami cache (the next call after revoke fails). */
  forget(apiKey: string): void {
    this.who.delete(Proxy.keyId(apiKey));
  }

  async chat(req: Request, pool: string): Promise<Response> {
    if (!POOL_RE.test(pool)) return err(404, "keypool_unknown_pool", "Unknown pool in the base URL.");
    const key = this.bearer(req);
    if (key instanceof Response) return key;
    const body = await readJson<Record<string, unknown>>(req, MAX_BODY, false);
    if (body instanceof Response) return body;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return err(400, "keypool_bad_json", "The request body must be a JSON object.");
    const wantsStream = body.stream === true;
    const id = Proxy.keyId(key);
    if (this.inflight.has(id)) return err(429, "keypool_seat_busy", "This seat already has a request in flight; Keypool runs one at a time per seat.", { "retry-after": "1" });
    this.inflight.add(id);
    try {
      let me: Whoami;
      let r: ChatEnvelope;
      try {
        me = await this.whoami(key);
        r = await this.contract.seat<ChatEnvelope>(key, "chat", { pool, body }, me.owner ?? undefined);
      } catch (e) {
        if (e instanceof InvokeError && e.status === 401) this.forget(key);
        return openaiError(invokeFailure(e));
      }
      return envelopeToResponse(r, wantsStream);
    } finally {
      this.inflight.delete(id);
    }
  }

  async models(req: Request, pool: string): Promise<Response> {
    if (!POOL_RE.test(pool)) return err(404, "keypool_unknown_pool", "Unknown pool in the base URL.");
    const key = this.bearer(req);
    if (key instanceof Response) return key;
    try {
      const me = await this.whoami(key);
      const s = await this.contract.seat<{ ok: boolean; pool?: { models?: string[] } }>(key, "seat-status", { pool }, me.owner ?? undefined);
      const models = s.pool?.models ?? [];
      return json({ object: "list", data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "keypool-pool" })) });
    } catch (e) {
      if (e instanceof InvokeError && e.status === 401) this.forget(key);
      return openaiError(invokeFailure(e));
    }
  }
}

function invokeFailure(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  // Only a real fetch timeout counts as one; "aborted" alone can be a contended-write refusal.
  const timedOut = (e instanceof Error && e.name === "TimeoutError") || /\btimed? ?out\b/i.test(msg);
  return mapInvokeError(e instanceof InvokeError ? e.status : undefined, msg, timedOut);
}

export function envelopeToResponse(r: ChatEnvelope, wantsStream: boolean): Response {
  if (!r || typeof r !== "object") return err(502, "keypool_internal", "Keypool's contract returned an unreadable reply.");
  // A policy refusal from the contract (caps, revoked, paused, bad request...).
  if (!r.ok && typeof r.status === "number" && typeof r.code === "string") {
    if (r.code === "keypool_upstream_unreachable") return err(504, "keypool_upstream_timeout", r.message ?? "The provider could not be reached within the egress limit.");
    return openaiError(mapDeny(r as ContractDeny));
  }
  const up = r.upstream_status;
  if (typeof up !== "number") return err(502, "keypool_internal", "Keypool's contract returned an unreadable reply.");
  if (up < 200 || up >= 300) {
    const detail = typeof r.body === "object" && r.body && "error" in r.body ? (r.body as { error: unknown }).error : r.body;
    return json({ error: { message: `The provider answered ${up}.`, type: "api_error", code: "keypool_upstream_error", provider_status: up, provider_error: detail } }, 502);
  }
  if (!wantsStream) return json(r.body, 200);
  return emulateStream(r.body);
}

/** Re-emit a finished chat.completion as a single chat.completion.chunk + [DONE]. */
export function emulateStream(body: unknown): Response {
  const b = (body ?? {}) as { id?: string; created?: number; model?: string; choices?: Array<{ index?: number; message?: { role?: string; content?: unknown }; finish_reason?: string }>; usage?: unknown };
  const chunk = {
    id: b.id ?? "chatcmpl-keypool",
    object: "chat.completion.chunk",
    created: b.created ?? Math.floor(Date.now() / 1000),
    model: b.model ?? "",
    choices: (b.choices ?? []).map((c, i) => ({ index: c.index ?? i, delta: { role: c.message?.role ?? "assistant", content: c.message?.content ?? "" }, finish_reason: c.finish_reason ?? "stop" })),
    usage: b.usage,
  };
  const text = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-keypool-streaming": "emulated" } });
}
