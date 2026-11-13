// Turning T3 usage reports into committed evidence: sha256 of the exact bytes T3 signed, decoded
// report, and email redaction (no email ever lands in build/evidence/).
import { createHash } from "node:crypto";

const EMAIL_SRC = "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}";
const EMAIL_TEST = new RegExp(EMAIL_SRC);
const EMAIL_ALL = new RegExp(EMAIL_SRC, "g");

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function containsEmail(v: unknown): boolean {
  return EMAIL_TEST.test(JSON.stringify(v ?? null));
}

/** Deep-copy with every email-shaped substring replaced by `[email]`. */
export function redactEmails<T>(v: T): T {
  return JSON.parse(JSON.stringify(v ?? null).replace(EMAIL_ALL, "[email]")) as T;
}

export interface ReportEvidence {
  window: { from_ms: number; to_ms: number };
  report_id: string;
  /** sha256 of the decoded report bytes exactly as T3 signed them. */
  report_sha256: string;
  /** The decoded report, verbatim when it carries no email; else redacted and flagged. */
  report: unknown;
  redacted: boolean;
  signature: unknown;
  truncated: boolean;
}

export function reportEvidence(r: { report_id: string; from_ms: number; to_ms: number; report_b64: string; signature: unknown; truncated: boolean }): ReportEvidence {
  const bytes = Buffer.from(r.report_b64, "base64");
  const text = bytes.toString("utf8");
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    decoded = text;
  }
  const redacted = containsEmail(decoded);
  return {
    window: { from_ms: r.from_ms, to_ms: r.to_ms },
    report_id: r.report_id,
    report_sha256: sha256Hex(bytes),
    report: redacted ? redactEmails(decoded) : decoded,
    redacted,
    signature: r.signature,
    truncated: r.truncated,
  };
}

/** `did:t3n:1a2b…9f` for public pages. */
export function shortDid(did: string): string {
  const h = did.replace(/^did:t3n:/, "");
  return h.length > 8 ? `did:t3n:${h.slice(0, 4)}…${h.slice(-2)}` : did;
}
