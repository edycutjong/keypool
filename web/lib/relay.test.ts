import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../app/t3/[...path]/route";
import { limited } from "./relay-guard";
import { missing, resolve } from "./config";

const ctx = (p: string) => ({ params: Promise.resolve({ path: p.split("/") }) });

afterEach(() => vi.restoreAllMocks());

describe("T3 relay", () => {
  it("refuses paths outside the node's public API", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    for (const p of ["admin/x", "api/../admin", "internal", "apix", "api/admin", "api//rpc", "api/./rpc"]) expect((await GET(new Request("http://l/t3/" + p), ctx(p))).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });
  it("refuses cross-site callers and over-declared bodies, and rate-limits per IP", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    expect((await GET(new Request("http://l/t3/status", { headers: { "sec-fetch-site": "cross-site" } }), ctx("status"))).status).toBe(403);
    expect((await POST(new Request("http://l/t3/api/rpc", { method: "POST", body: "x", headers: { origin: "https://evil.example", host: "l" } }), ctx("api/rpc"))).status).toBe(403);
    expect((await POST(new Request("http://l/t3/api/rpc", { method: "POST", body: "x", headers: { "content-length": "999999" } }), ctx("api/rpc"))).status).toBe(413);
    expect(f).not.toHaveBeenCalled();
    expect(limited("9.9.9.9", 1)).toBe(false);
    for (let i = 0; i < 239; i++) limited("9.9.9.9", 2);
    expect(limited("9.9.9.9", 3)).toBe(true);
    expect(limited("9.9.9.9", 1 + 61_000)).toBe(false);
  });
  it("forwards to the fixed node, sends only session headers and drops the node's CORS + cookie headers", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200, headers: { "session-id": "s1", "set-cookie": "a=b", "access-control-allow-origin": "*" } }));
    const res = await POST(new Request("http://l/t3/api/rpc?x=1", { method: "POST", body: "ct", headers: { cookie: "kp=1", "x-vercel-ip-city": "Jakarta", origin: "http://l", host: "l", "content-type": "application/octet-stream" } }), ctx("api/rpc"));
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://cn-api.sg.testnet.t3n.terminal3.io/api/rpc?x=1");
    const h = new Headers(init.headers);
    expect(h.get("cookie")).toBeNull();
    expect(h.get("origin")).toBeNull();
    expect(h.get("x-vercel-ip-city")).toBeNull();
    expect(h.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("session-id")).toBe("s1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("rejects bodies over 256 KiB and reports an unreachable node as 502", async () => {
    expect((await POST(new Request("http://l/t3/api/rpc", { method: "POST", body: new Uint8Array(256 * 1024 + 1) }), ctx("api/rpc"))).status).toBe(413);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect((await GET(new Request("http://l/t3/status"), ctx("status"))).status).toBe(502);
  });
});

describe("config", () => {
  it("stays unconfigured (API off) until every variable is set and the session secret is long enough", () => {
    expect(resolve({} as NodeJS.ProcessEnv)).toBeNull();
    expect(missing({} as NodeJS.ProcessEnv).length).toBe(6);
    const env = { T3_API_KEY: "k", KEYPOOL_CONTRACT_NAME: "n", KEYPOOL_CONTRACT_ID: "i", KEYPOOL_CONTRACT_VERSION: "1.0.0", KEYPOOL_PUBLIC_URL: "https://x/" } as unknown as NodeJS.ProcessEnv;
    expect(resolve({ ...env, KEYPOOL_SESSION_SECRET: "short" })).toBeNull();
    expect(resolve({ ...env, KEYPOOL_SESSION_SECRET: "s".repeat(32) })?.cfg.publicUrl).toBe("https://x");
  });
});
