import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Record<string, unknown[]> = {};
vi.mock("@terminal3/t3n-sdk", () => {
  class T3nClient {
    constructor(public cfg: unknown) {
      calls.ctor = [cfg];
    }
    async handshake() {}
    async authenticate(input: unknown) {
      calls.auth = [input];
      return { value: "did:t3n:" + "b".repeat(40) };
    }
  }
  class TenantClient {
    constructor(public cfg: unknown) {
      calls.tenant = [cfg];
    }
  }
  return {
    T3nClient,
    TenantClient,
    setEnvironment: (e: string) => (calls.env = [e]),
    loadWasmComponent: async () => ({ wasm: true }),
    resolveTrustAnchor: async (e: string) => ({ expected_peer_ids: ["p"], env: e }),
    getNodeUrl: () => "https://node.testnet.example",
    eth_get_address: () => "0xabc",
    metamask_sign: () => () => "sig",
    createEthAuthInput: (a: string) => ({ method: "eth", address: a }),
    createEmailOtpAuthInput: (c: unknown) => ({ method: "email_otp", credentials: c }),
  };
});

const { openSession } = await import("./session.js");

describe("openSession", () => {
  beforeEach(() => Object.keys(calls).forEach((k) => delete calls[k]));

  it("member email OTP: verified trust anchor, no tenant client", async () => {
    const s = await openSession({ kind: "email", email: "m@example.com", getOtpCode: async () => "123456" });
    const cfg = calls.ctor[0] as { trustAnchor: Record<string, unknown> };
    expect(cfg.trustAnchor).toEqual({ expected_peer_ids: ["p"], env: "testnet" });
    expect(cfg.trustAnchor).not.toHaveProperty("unsafe_trust_server");
    expect((calls.auth[0] as { method: string }).method).toBe("email_otp");
    expect(calls.env).toEqual(["testnet"]);
    expect(s.tenant).toBeUndefined();
    expect(s.did).toMatch(/^did:t3n:[0-9a-f]{40}$/);
  });

  it("admin eth key: tenant client bound to the session DID", async () => {
    const s = await openSession({ kind: "eth", privateKey: "0x" + "1".repeat(64) });
    expect(s.tenant).toBeDefined();
    expect((calls.tenant[0] as { tenantDid: string }).tenantDid).toBe(s.did);
  });
});
