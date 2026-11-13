import { describe, expect, it } from "vitest";
import { InvokeError } from "@terminal3/t3n-sdk";
import { Proxy } from "./proxy.js";
import { FakeContract, FakeOrg, MEMBER, POOL, SEAT_KEY, post } from "./fakes.test-util.js";

const ok = { ok: true, upstream_status: 200, body: { id: "c1", object: "chat.completion", model: "qwen3.8-flash", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { total_tokens: 12 } }, custom: { pool: POOL, seat: "0", tok: "12" } };
const chatReq = (body: unknown = { model: "qwen3.8-flash", messages: [{ role: "user", content: "hello" }] }, key = SEAT_KEY) =>
  post(`/p/${POOL}/v1/chat/completions`, body, { authorization: `Bearer ${key}` });

function setup(seatReply: unknown = ok) {
  const contract = new FakeContract();
  const org = new FakeOrg();
  contract.seatReply = seatReply;
  return { contract, org, proxy: new Proxy(contract, org) };
}

describe("proxy: POST chat/completions", () => {
  it("refuses a missing or malformed key without touching T3", async () => {
    const { proxy, contract, org } = setup();
    for (const auth of [undefined, "Bearer sk-openai-123", "Basic abc", `Bearer ${SEAT_KEY} extra`]) {
      const r = await proxy.chat(post(`/p/${POOL}/v1/chat/completions`, {}, auth ? { authorization: auth } : {}), POOL);
      expect(r.status).toBe(401);
      expect((await r.json()).error.code).toBe("keypool_missing_key");
    }
    expect(contract.calls.length + org.calls.length).toBe(0);
  });

  it("passes the provider reply through and acts for the member (pii_did = whoami.owner)", async () => {
    const { proxy, contract } = setup();
    const r = await proxy.chat(chatReq(), POOL);
    expect(r.status).toBe(200);
    expect((await r.json()).choices[0].message.content).toBe("hi");
    const [name, arg] = contract.calls[0] as [string, { input: { pool: string }; piiDid: string; apiKey: string }];
    expect(name).toBe("seat:chat");
    expect(arg.piiDid).toBe(MEMBER);
    expect(arg.input.pool).toBe(POOL);
  });

  it("emulates streaming as one SSE chunk + [DONE], flagged", async () => {
    const { proxy } = setup();
    const r = await proxy.chat(chatReq({ model: "qwen3.8-flash", stream: true, messages: [{ role: "user", content: "x" }] }), POOL);
    expect(r.headers.get("content-type")).toBe("text/event-stream");
    expect(r.headers.get("x-keypool-streaming")).toBe("emulated");
    const text = await r.text();
    expect(text).toContain('"object":"chat.completion.chunk"');
    expect(text).toContain('"content":"hi"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
  });

  it("AC-3: over cap → 429 with reset headers", async () => {
    const { proxy } = setup({ ok: false, status: 429, code: "keypool_allowance_exhausted", message: "daily request allowance used up", reset_ms: 3_600_500 });
    const r = await proxy.chat(chatReq(), POOL);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("3601");
    expect(r.headers.get("x-keypool-reset")).toBe("3601");
    expect((await r.json()).error.type).toBe("rate_limit_error");
  });

  it("AC-3: revoked → 401 and the whoami cache is dropped", async () => {
    const { proxy, contract, org } = setup();
    await proxy.chat(chatReq(), POOL);
    contract.seatReply = new InvokeError("principal deleted", 401);
    const r = await proxy.chat(chatReq(), POOL);
    expect(r.status).toBe(401);
    expect((await r.json()).error.code).toBe("keypool_seat_revoked");
    await proxy.chat(chatReq(), POOL);
    expect(org.calls.filter((c) => c[0] === "whoami").length).toBe(2);
  });

  it("AC-3: wrong model → 400; contract revoke refusal → 403", async () => {
    let { proxy } = setup({ ok: false, status: 400, code: "keypool_model_not_allowed", message: "model gpt-4o is not in this pool" });
    let r = await proxy.chat(chatReq(), POOL);
    expect([r.status, (await r.json()).error.code]).toEqual([400, "keypool_model_not_allowed"]);
    ({ proxy } = setup({ ok: false, status: 403, code: "keypool_seat_revoked", message: "revoked" }));
    r = await proxy.chat(chatReq(), POOL);
    expect(r.status).toBe(403);
  });

  it("AC-3: upstream timeout → 504 (contract-reported and invoke timeout)", async () => {
    let { proxy } = setup({ ok: false, status: 504, code: "keypool_upstream_unreachable", custom: {} });
    let r = await proxy.chat(chatReq(), POOL);
    expect([r.status, (await r.json()).error.code]).toEqual([504, "keypool_upstream_timeout"]);
    ({ proxy } = setup(new InvokeError("The operation timed out")));
    r = await proxy.chat(chatReq(), POOL);
    expect(r.status).toBe(504);
  });

  it("provider error → 502 with the provider status; out of credits → 402; egress denied → 403", async () => {
    let { proxy } = setup({ ok: false, upstream_status: 500, body: { error: { message: "boom" } }, custom: {} });
    let r = await proxy.chat(chatReq(), POOL);
    const j = await r.json();
    expect([r.status, j.error.code, j.error.provider_status]).toEqual([502, "keypool_upstream_error", 500]);
    ({ proxy } = setup(new InvokeError("insufficient credit balance", 400)));
    expect((await proxy.chat(chatReq(), POOL)).status).toBe(402);
    ({ proxy } = setup(new InvokeError("host/http.egress_denied", 403)));
    r = await proxy.chat(chatReq(), POOL);
    expect((await r.json()).error.code).toBe("keypool_delegation_missing");
  });

  it("AC-3/4: a revoked key on a cold cache (whoami fails) → 401 for chat and models", async () => {
    const { proxy, org, contract } = setup();
    org.whoamiReply = new InvokeError("unknown principal", 404);
    const r = await proxy.chat(chatReq(), POOL);
    expect([r.status, (await r.json()).error.code]).toEqual([401, "keypool_seat_revoked"]);
    const m = await proxy.models(new Request(`https://k/p/${POOL}/v1/models`, { headers: { authorization: `Bearer ${SEAT_KEY}` } }), POOL);
    expect(m.status).toBe(401);
    expect(contract.calls.length).toBe(0);
  });

  it("a key that failed to resolve is not looked up again for 10 s", async () => {
    const { proxy, org } = setup();
    org.whoamiReply = new InvokeError("unknown principal", 401);
    await proxy.chat(chatReq(), POOL);
    await proxy.chat(chatReq(), POOL);
    expect(org.calls.filter((c) => c[0] === "whoami").length).toBe(1);
  });

  it("a junk secret with a known key id cannot hold the seat's lock", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { proxy } = setup(async () => {
      await gate;
      return ok;
    });
    const junk = proxy.chat(chatReq(undefined, SEAT_KEY.replace(/\.[^.]+$/, ".junkjunkjunkjunk")), POOL);
    await new Promise((r) => setTimeout(r, 5));
    const realP = proxy.chat(chatReq(), POOL);
    release();
    expect((await realP).status).toBe(200);
    await junk;
  });

  it("'aborted' in a contended-write message stays 503, a real timeout is 504", async () => {
    let { proxy } = setup(new InvokeError("transaction aborted: contended", 503));
    expect((await proxy.chat(chatReq(), POOL)).status).toBe(503);
    const t = new Error("signal timed out");
    t.name = "TimeoutError";
    ({ proxy } = setup(t));
    expect((await proxy.chat(chatReq(), POOL)).status).toBe(504);
  });

  it("contended write (503) → retryable", async () => {
    const { proxy } = setup(new InvokeError("contended", 503));
    const r = await proxy.chat(chatReq(), POOL);
    expect([r.status, r.headers.get("retry-after")]).toEqual([503, "1"]);
  });

  it("one call in flight per seat key", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const { proxy } = setup(async () => {
      await gate;
      return ok;
    });
    const first = proxy.chat(chatReq(), POOL);
    await new Promise((r) => setTimeout(r, 5));
    const second = await proxy.chat(chatReq(), POOL);
    expect([second.status, (await second.json()).error.code]).toEqual([429, "keypool_seat_busy"]);
    release();
    expect((await first).status).toBe(200);
    expect((await proxy.chat(chatReq(), POOL)).status).toBe(200);
  });

  it("refuses an oversized body before any T3 call", async () => {
    const { proxy, contract } = setup();
    const big = { model: "m", messages: [{ role: "user", content: "x".repeat(300 * 1024) }] };
    const r = await proxy.chat(chatReq(big), POOL);
    expect(r.status).toBe(413);
    expect(contract.calls.length).toBe(0);
  });

  it("never echoes the seat key", async () => {
    for (const reply of [ok, new InvokeError(`bad key ${SEAT_KEY}`, 401), new Error(`fetch ${SEAT_KEY}`)]) {
      const { proxy } = setup(reply);
      const r = await proxy.chat(chatReq(), POOL);
      expect(await r.text()).not.toContain("s3cret");
    }
  });

  it("rejects a malformed pool id", async () => {
    const { proxy } = setup();
    expect((await proxy.chat(chatReq(), "../etc")).status).toBe(404);
  });
});

describe("proxy: GET models", () => {
  it("lists the pool's allowed models from seat-status", async () => {
    const { proxy, contract } = setup({ ok: true, pool: { models: ["qwen3.8-flash", "qwen3.8-plus"] } });
    const r = await proxy.models(new Request(`https://k/p/${POOL}/v1/models`, { headers: { authorization: `Bearer ${SEAT_KEY}` } }), POOL);
    const j = await r.json();
    expect(j.object).toBe("list");
    expect(j.data.map((m: { id: string }) => m.id)).toEqual(["qwen3.8-flash", "qwen3.8-plus"]);
    expect(contract.calls[0][0]).toBe("seat:seat-status");
  });
});
