// Synthetic fixtures signed with a throwaway key: they test the checker's logic, not T3's format
// (the first real report is saved verbatim by the spike's `usage` stage, AC-0 (f)).
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { SigningKey, Wallet, keccak256 } from "ethers";
import { verifyUsageReport } from "./verify.js";

const wallet = new Wallet("0x" + "11".repeat(32));
const body = Buffer.from(JSON.stringify({ org: "did:t3n:ab", entries: [{ did: "did:t3n:cd", credits: 3 }] }));
const sha = "0x" + createHash("sha256").update(body).digest("hex");

function signed(digest: string, extra: Record<string, unknown> = {}) {
  const sig = new SigningKey(wallet.privateKey).sign(digest).serialized;
  return { report_b64: body.toString("base64"), signature: { alg: "secp256k1", node_id: wallet.address, payload_hash: digest, sig, pub_key: wallet.signingKey.publicKey, ...extra } };
}

describe("verifyUsageReport", () => {
  it("accepts a sha256 digest signed by node_id", () => {
    const c = verifyUsageReport(signed(sha));
    expect([c.hash_alg, c.sig_ok, c.sig_scheme, c.pub_key_matches]).toEqual(["sha256", true, "digest", true]);
  });

  it("accepts keccak256 and an EIP-191 personal-sign over the digest", async () => {
    const k = keccak256(body);
    expect(verifyUsageReport(signed(k)).hash_alg).toBe("keccak256");
    const personal = await wallet.signMessage(Buffer.from(k.slice(2), "hex"));
    const c = verifyUsageReport({ report_b64: body.toString("base64"), signature: { node_id: wallet.address, payload_hash: k, sig: personal } });
    expect([c.sig_ok, c.sig_scheme]).toEqual([true, "eip191-digest"]);
  });

  it("flags tampered bytes, a wrong signer, and unknown encodings", () => {
    const tampered = { ...signed(sha), report_b64: Buffer.from(body.toString().replace("3", "9")).toString("base64") };
    const t = verifyUsageReport(tampered);
    expect([t.hash_ok, t.sig_ok]).toEqual([false, false]);
    const other = verifyUsageReport(signed(sha, { node_id: "0x" + "22".repeat(20) }));
    expect([other.sig_ok, other.pub_key_matches]).toEqual([false, false]);
    const odd = verifyUsageReport({ report_b64: body.toString("base64"), signature: { node_id: wallet.address, payload_hash: sha, sig: { r: "x" } } });
    expect(odd.sig_ok).toBeNull();
    expect(verifyUsageReport({ report_b64: "", signature: null }).sig_ok).toBeNull();
    // Odd-length hex or a non-address node_id: unknown, never a throw or a false "forged".
    expect(verifyUsageReport({ report_b64: body.toString("base64"), signature: { node_id: wallet.address, payload_hash: sha, sig: "0xabc" } }).sig_ok).toBeNull();
    expect(verifyUsageReport(signed(sha, { node_id: "peer-12D3KooW" })).sig_ok).toBeNull();
  });
});
