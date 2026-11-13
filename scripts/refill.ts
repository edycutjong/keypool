// Weekly seat refill: fund every ACTIVE seat with the same number of T3 credits from the org
// (`fundAgent(…, { fromOrg })`). Dry run by default; `--apply` sends the transfers.
//
//   npm run refill -- 70            # list what would be funded
//   npm run refill -- 70 --apply    # fund
//
// Credits are testnet credits. Internal seats (evidence/internal-dids.json) are skipped.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { shortDid } from "../t3/src/index.js";
import type { SeatRow } from "../server/src/report.js";
import { t3Ports } from "../server/src/t3ports.js";

const ROOT = new URL("..", import.meta.url).pathname;
const MAX_PER_SEAT = 1_000;

async function main() {
  const [amountArg, flag] = process.argv.slice(2);
  const amount = Number(amountArg);
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_PER_SEAT) throw new Error(`usage: refill <credits 1-${MAX_PER_SEAT}> [--apply]`);
  const apply = flag === "--apply";
  const creds = Object.fromEntries(
    readFileSync(join(homedir(), ".config", "t3", "keypool.env"), "utf8")
      .split("\n")
      .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => [m[1], m[2].replace(/^["']|["']$/g, "")]),
  );
  const state = JSON.parse(readFileSync(join(homedir(), ".config", "t3", "keypool-spike.json"), "utf8")) as { contract: string; version: string };
  const internalPath = join(ROOT, "evidence", "internal-dids.json");
  const internal: string[] = existsSync(internalPath) ? (JSON.parse(readFileSync(internalPath, "utf8")) as { dids: string[] }).dids : [];
  const { contract, org } = await t3Ports({ adminKey: creds.T3_API_KEY, orgDid: creds.T3_ORG_DID, contractName: state.contract, contractId: state.contract, contractVersion: state.version });
  const { seats } = await contract.admin<{ seats: SeatRow[] }>("seat-export", {});
  const targets = seats.filter((s) => s.status === "active" && !internal.includes(s.member_did) && !internal.includes(s.agent_did));
  console.log(`${targets.length} active seat(s) × ${amount} credits = ${targets.length * amount}${apply ? "" : " (dry run; add --apply)"}`);
  for (const s of targets) {
    if (!apply) {
      console.log(`  would fund ${shortDid(s.agent_did)}`);
      continue;
    }
    const seq = await org.topUp(s.agent_did, amount);
    console.log(`  funded ${shortDid(s.agent_did)} (seq ${seq})`);
  }
}

main().catch((e) => {
  console.error(`refill FAILED: ${(e as Error).message}`);
  process.exit(1);
});
