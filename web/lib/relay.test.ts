import { afterEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../app/t3/[...path]/route";
import { missing, resolve } from "./config";

const ctx = (p: string) => ({ params: Promise.resolve({ path: p.split("/") }) });

afterEach(() => vi.restoreAllMocks());

describe("T3 relay", () => {
  it("refuses paths outside the node's public API", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    for (const p of ["admin/x", "api/../admin", "internal", "apix"]) expect((await GET(new Request("http://l/t3/" + p), ctx(p))).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });
  it("forwards to the fixed node, drops cookies/origin and the node's CORS + cookie headers", async () => {
    const f = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200, headers: { "session-id": "s1", "set-cookie": "a=b", "access-control-allow-origin": "*" } }));
    const res = await POST(new Request("http://l/t3/api/rpc?x=1", { method: "POST", body: "ct", headers: { cookie: "kp=1", origin: "http://l", "content-type": "application/octet-stream" } }), ctx("api/rpc"));
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://cn-api.sg.testnet.t3n.terminal3.io/api/rpc?x=1");
    const h = new Headers(init.headers);
    expect(h.get("cookie")).toBeNull();
    expect(h.get("origin")).toBeNull();
    expect(h.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("session-id")).toBe("s1");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("rejects bodies over 1 MiB and reports an unreachable node as 502", async () => {
    expect((await POST(new Request("http://l/t3/api/rpc", { method: "POST", body: new Uint8Array(1024 * 1024 + 1) }), ctx("api/rpc"))).status).toBe(413);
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
