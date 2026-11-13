import { describe, expect, it } from "vitest";
import { seatGrants } from "./grants.js";

const agent = "did:t3n:" + "a1".repeat(20);

describe("seatGrants", () => {
  it("emits one row per function, egress host only on chat", () => {
    const g = seatGrants({ agentDid: agent, contractId: "z:ff:keypool", upstreamHost: "dashscope-intl.aliyuncs.com", functions: ["chat", "seat-status"] });
    expect(g.map((r) => r.function)).toEqual(["chat", "seat-status"]);
    expect(seatGrants({ agentDid: agent, contractId: "c", upstreamHost: "x.com" }).map((r) => r.function)).toEqual(["chat", "seat-status"]);
    expect(g[0].allowed_hosts).toEqual(["dashscope-intl.aliyuncs.com"]);
    expect(g[1].allowed_hosts).toBeUndefined();
    expect(g.every((r) => r.grantee === agent && r.version_req === "^1" && r.contract_id === "z:ff:keypool")).toBe(true);
  });

  it("refuses wildcards, bad DIDs and bad hosts", () => {
    expect(() => seatGrants({ agentDid: agent, contractId: "c", upstreamHost: "x.com", functions: ["*"] })).toThrow(/never/);
    expect(() => seatGrants({ agentDid: "did:t3n:xyz", contractId: "c", upstreamHost: "x.com" })).toThrow(/agentDid/);
    for (const h of ["https://x.com", "localhost", "10.0.0.1", "x.com/v1", "10.0.0.1.example.com", "API.openai.com"]) {
      expect(() => seatGrants({ agentDid: agent, contractId: "c", upstreamHost: h })).toThrow(/host/);
    }
  });
});
