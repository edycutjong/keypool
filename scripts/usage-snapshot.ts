// Daily traction evidence: T3's signed org usage report for the previous 24 h window (+ its offline
// hash and signature check), the org activity count (day-granular: T3 widens the window to the UTC
// days it touches), and Keypool's own seat counters from the contract,
// written to evidence/usage/YYYY-MM-DD.json. No emails (the report is redacted if it carries any,
// and then says so), no seat labels, no keys. Internal DIDs from evidence/internal-dids.json are
// excluded from Keypool's own seat counts (traction, external_member_dids, per-pool rows) and
// listed only as a number; T3's signed report and activity_count are org-wide and include them.
//
//   npm run usage-snapshot             # window = the previous 24 h, ending now
//
// Needs ~/.config/t3/keypool.env and the deployed contract (see scripts/spike.ts `deploy`).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { redactEmails } from "../t3/src/index.js";
import { summarise } from "../server/src/report.js";
import type { SeatRow } from "../server/src/report.js";
import { t3Ports } from "../server/src/t3ports.js";

const ROOT = new URL("..", import.meta.url).pathname;
const env = (p: string) =>
  Object.fromEntries(
    readFileSync(p, "utf8")
      .split("\n")
      .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
  );

async function main() {
  const creds = env(join(homedir(), ".config", "t3", "keypool.env"));
  const state = JSON.parse(readFileSync(join(homedir(), ".config", "t3", "keypool-spike.json"), "utf8")) as { contract: string; version: string };
  const internalPath = join(ROOT, "evidence", "internal-dids.json");
  const internal: string[] = existsSync(internalPath) ? (JSON.parse(readFileSync(internalPath, "utf8")) as { dids: string[] }).dids : [];
  const { contract, org } = await t3Ports({ adminKey: creds.T3_API_KEY, orgDid: creds.T3_ORG_DID, contractName: state.contract, contractId: state.contract, contractVersion: state.version });

  const to = Date.now();
  const from = to - 86_400_000;
  const [usage, exp] = await Promise.all([org.usageEvidence(from, to), contract.admin<{ seats: SeatRow[]; version: string }>("seat-export", {})]);
  const external = exp.seats.filter((s) => !internal.includes(s.member_did) && !internal.includes(s.agent_did));
  const byPool = new Map<string, { seats: number; calls: number; tokens: number }>();
  for (const s of external) {
    const p = byPool.get(s.pool) ?? { seats: 0, calls: 0, tokens: 0 };
    p.seats++;
    p.calls += s.calls_ok;
    p.tokens += s.tok_total;
    byPool.set(s.pool, p);
  }
  const out = redactEmails({
    network: "T3 testnet",
    window: usage.window,
    report_id: usage.report_id,
    report_sha256: usage.report_sha256,
    report: usage.report,
    report_redacted: usage.redacted,
    signature: usage.signature,
    signature_check: usage.check,
    truncated: usage.truncated,
    activity_count: usage.activity_count,
    traction: summarise(exp.seats, internal, Math.floor(to / 1000)),
    external_member_dids: [...new Set(external.map((s) => s.member_did))].length,
    internal_excluded: exp.seats.length - external.length,
    // Pools are hashed: their ids are invite-link material.
    pools: [...byPool].map(([id, p]) => ({ pool_hash: createHash("sha256").update(id).digest("hex").slice(0, 12), ...p })),
    contract_version: exp.version,
    recorded_at: new Date(to).toISOString(),
  });
  const dir = join(ROOT, "evidence", "usage");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date(to).toISOString().slice(0, 10)}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  console.log(`→ ${file.slice(ROOT.length)}`);
}

main().catch((e) => {
  console.error(`usage-snapshot FAILED: ${(e as Error).message}`);
  process.exit(1);
});
