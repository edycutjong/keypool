// Offline check of T3's signed org usage report, so /traction can show "signature verified" rather
// than "T3 said so". What it checks: the report bytes hash to `payload_hash`, and the signature (raw
// digest, EIP-191 over the digest, or EIP-191 over the report bytes) recovers to `node_id` (and `pub_key`, when given,
// derives the same address). What it
// does NOT prove offline: that `node_id` is a member of the T3 node set — that needs the cluster's
// trust manifest, and /api/report states it in its `note`. The exact `alg` / `sig` encodings are not documented
// (the spike's `usage` stage will save the first real report verbatim), so every
// recognised variant is tried and an unrecognised encoding returns `sig_ok: null`, never a guess.
// Tested only against synthetic fixtures so far.
import { createHash } from "node:crypto";
import { computeAddress, getBytes, hashMessage, keccak256, recoverAddress, Signature } from "ethers";

export interface SignedReport {
  report_b64: string;
  signature: { alg?: string; node_id?: string; payload_hash?: string; sig?: unknown; pub_key?: unknown } | null | undefined;
}

export interface ReportCheck {
  /** Which digest of the decoded report bytes equals `payload_hash`, if any. */
  hash_alg: "sha256" | "keccak256" | null;
  hash_ok: boolean;
  /** true / false when the signature encoding was recognised; null when it was not. */
  sig_ok: boolean | null;
  /** How the signer was recovered: over the raw digest, or as an EIP-191 personal message. */
  sig_scheme: "digest" | "eip191-digest" | "eip191-bytes" | null;
  recovered: string | null;
  node_id: string | null;
  pub_key_matches: boolean | null;
  note: string;
}

const hex0x = (s: string) => (s.startsWith("0x") ? s : `0x${s}`).toLowerCase();

function asHex(v: unknown): string | null {
  if (typeof v === "string" && /^(0x)?([0-9a-fA-F]{2})+$/.test(v)) return hex0x(v);
  if (typeof v === "string") {
    try {
      const b = Buffer.from(v, "base64");
      if (b.length > 0) return `0x${b.toString("hex")}`;
    } catch {
      /* fall through */
    }
  }
  if (Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 0 && n < 256)) return `0x${Buffer.from(v as number[]).toString("hex")}`;
  return null;
}

export function verifyUsageReport(r: SignedReport): ReportCheck {
  const bytes = Buffer.from(r.report_b64, "base64");
  const sig = r.signature ?? {};
  const want = typeof sig.payload_hash === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(sig.payload_hash) ? hex0x(sig.payload_hash) : null;
  const sha = `0x${createHash("sha256").update(bytes).digest("hex")}`;
  const kec = keccak256(bytes);
  const hash_alg = want === sha ? "sha256" : want === kec ? "keccak256" : null;
  // Only a 20-byte address can be compared with a recovered signer; anything else is "unknown".
  const nodeId = typeof sig.node_id === "string" && /^(0x)?[0-9a-fA-F]{40}$/.test(sig.node_id) ? hex0x(sig.node_id) : null;
  const base: ReportCheck = { hash_alg, hash_ok: hash_alg !== null, sig_ok: null, sig_scheme: null, recovered: null, node_id: nodeId, pub_key_matches: null, note: "" };

  const pub = asHex(sig.pub_key);
  if (pub && nodeId) {
    try {
      base.pub_key_matches = computeAddress(pub).toLowerCase() === nodeId;
    } catch {
      base.pub_key_matches = null;
    }
  }
  const sigHex = asHex(sig.sig);
  if (!want || !sigHex || !nodeId || sigHex.length !== 2 + 65 * 2) {
    return { ...base, note: "signature encoding not recognised (expected a 65-byte secp256k1 r||s||v); recorded verbatim" };
  }
  let parsed: Signature;
  try {
    parsed = Signature.from(sigHex);
  } catch {
    return { ...base, note: "signature bytes did not parse as secp256k1 r||s||v" };
  }
  const attempts: Array<[ReportCheck["sig_scheme"], string]> = [
    ["digest", want],
    ["eip191-digest", hashMessage(getBytes(want))],
    ["eip191-bytes", hashMessage(bytes)],
  ];
  for (const [scheme, digest] of attempts) {
    try {
      const who = recoverAddress(digest, parsed).toLowerCase();
      if (who === nodeId) return { ...base, sig_ok: base.hash_ok, sig_scheme: scheme, recovered: who, note: base.hash_ok ? "hash and signature check out against node_id" : "signature recovers to node_id but the report bytes do not hash to payload_hash" };
    } catch {
      /* try the next scheme */
    }
  }
  return { ...base, sig_ok: false, note: "no recognised scheme recovers node_id from the signature" };
}
