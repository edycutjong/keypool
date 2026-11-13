// Reads the daily evidence commits (evidence/usage/YYYY-MM-DD.json). The traction page shows only
// what is in these files or in a live T3 read: no file, no number.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface Snapshot {
  file: string;
  date: string;
  recorded_at: string;
  report_sha256: string;
  report_id?: string;
  signature_check?: { payload_hash_ok?: boolean; sig_ok?: boolean | null } | null;
  activity_count?: number;
  traction: { registered: number; active: number; repeat: number; active_7d: number; calls_ok: number; internal_excluded: number; pools_with_active_members: number };
  external_member_dids?: number;
  internal_excluded?: number;
  contract_version?: string;
}

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;

export function evidenceDir(cwd = process.cwd()): string {
  // `next` runs from web/ (dev, build) or the repo root (some hosts); evidence/ is a sibling of web/.
  for (const c of [path.join(cwd, "..", "evidence", "usage"), path.join(cwd, "evidence", "usage")]) if (existsSync(c)) return c;
  return path.join(cwd, "..", "evidence", "usage");
}

export function readSnapshots(dir = evidenceDir()): Snapshot[] {
  if (!existsSync(dir)) return [];
  const out: Snapshot[] = [];
  for (const f of readdirSync(dir).filter((n) => DAY_FILE.test(n)).sort()) {
    try {
      const j = JSON.parse(readFileSync(path.join(dir, f), "utf8")) as Partial<Snapshot>;
      if (!j.traction || typeof j.traction !== "object" || typeof j.report_sha256 !== "string" || typeof j.recorded_at !== "string") continue;
      out.push({ ...(j as Snapshot), file: f, date: f.slice(0, 10) });
    } catch {
      /* a malformed file is skipped, never shown */
    }
  }
  return out;
}
