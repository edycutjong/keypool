import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readSnapshots } from "./evidence";

const snap = (n: number) => JSON.stringify({ recorded_at: "2026-11-21T00:00:00Z", report_sha256: "ab".repeat(32), traction: { registered: n, active: n, repeat: 0, active_7d: n, calls_ok: n, internal_excluded: 0, pools_with_active_members: 1 } });

describe("readSnapshots", () => {
  it("returns [] when the folder does not exist (no number is invented)", () => {
    expect(readSnapshots(path.join(tmpdir(), "kp-nope-" + Date.now()))).toEqual([]);
  });
  it("reads dated files in order and skips malformed or misnamed ones", () => {
    const d = mkdtempSync(path.join(tmpdir(), "kp-ev-"));
    writeFileSync(path.join(d, "2026-11-22.json"), snap(2));
    writeFileSync(path.join(d, "2026-11-21.json"), snap(1));
    writeFileSync(path.join(d, "2026-11-23.json"), "{not json");
    writeFileSync(path.join(d, "notes.json"), snap(9));
    writeFileSync(path.join(d, "2026-11-24.json"), JSON.stringify({ traction: {} }));
    const s = readSnapshots(d);
    expect(s.map((x) => x.date)).toEqual(["2026-11-21", "2026-11-22"]);
    expect(s[1].traction.registered).toBe(2);
  });
});
