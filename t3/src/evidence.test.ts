import { describe, expect, it } from "vitest";
import { containsEmail, redactEmails, reportEvidence, sha256Hex, shortDid } from "./evidence.js";

describe("evidence", () => {
  it("hashes the exact signed bytes and keeps an email-free report verbatim", () => {
    const report = JSON.stringify({ rows: [{ did: "did:t3n:" + "1".repeat(40), credits: 3 }] });
    const ev = reportEvidence({ report_id: "r1", from_ms: 1, to_ms: 2, report_b64: Buffer.from(report).toString("base64"), signature: { sig: "s" }, truncated: false });
    expect(ev.report_sha256).toBe(sha256Hex(report));
    expect(ev.redacted).toBe(false);
    expect(ev.report).toEqual(JSON.parse(report));
  });

  it("redacts emails and flags it", () => {
    const report = JSON.stringify({ rows: [{ owner: "rina.s@gmail.com" }] });
    const ev = reportEvidence({ report_id: "r2", from_ms: 1, to_ms: 2, report_b64: Buffer.from(report).toString("base64"), signature: null, truncated: false });
    expect(ev.redacted).toBe(true);
    expect(JSON.stringify(ev.report)).not.toContain("@gmail.com");
    expect(containsEmail(ev.report)).toBe(false);
    expect(containsEmail({ a: "x@y.io" })).toBe(true);
    expect(containsEmail({ a: "x@y.io" })).toBe(true); // stateless across calls
    expect(redactEmails({ a: ["p@q.org"] })).toEqual({ a: ["[email]"] });
  });

  it("shortens DIDs for public pages", () => {
    expect(shortDid("did:t3n:1a2b" + "0".repeat(34) + "9f")).toBe("did:t3n:1a2b…9f");
  });
});
