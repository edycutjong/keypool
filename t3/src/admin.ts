// Org-admin side of a seat's life: mint (createAgent + initialCredits) → hand to the member
// (updateAgent ownerDid) → top up (fundAgent fromOrg) → revoke (deleteAgent); plus the org usage
// and activity reads that feed /traction. Each method is a thin, typed call so P1b's API routes
// and scripts/spike.ts exercise the same code.
import { createUsageReportClientFromSession } from "@terminal3/t3n-sdk";
import type { T3nClient } from "@terminal3/t3n-sdk";
import { reportEvidence, type ReportEvidence } from "./evidence.js";
import { verifyUsageReport, type ReportCheck } from "./verify.js";

export interface MintedSeat {
  agentDid: string;
  /** The seat's T3 API key: shown once to the member, never stored by Keypool. */
  apiKey: string;
  keyId: string;
}

export class SeatAdmin {
  constructor(
    private readonly client: T3nClient,
    private readonly orgDid: string,
    private readonly nodeUrl: string,
  ) {}

  /** createAgent with `initialCredits` funds the agent from the org balance in the same tx. */
  async mint(name: string, initialCredits?: number): Promise<MintedSeat> {
    const r = await this.client.createAgent(this.orgDid, name, initialCredits ? { initialCredits } : undefined);
    return { agentDid: r.agentDid.value, apiKey: r.apiKey, keyId: r.keyId };
  }

  /** The member becomes the agent's owner of record. */
  async assignOwner(agentDid: string, memberDid: string): Promise<void> {
    await this.client.updateAgent(this.orgDid, agentDid, { ownerDid: memberDid });
  }

  /** Top-up from the org's balance (falls back to the caller's own balance when fromOrg is false). */
  async topUp(agentDid: string, amount: number, fromOrg = true): Promise<number> {
    const r = await this.client.fundAgent(agentDid, amount, fromOrg ? { fromOrg: this.orgDid, note: "keypool top-up" } : { note: "keypool top-up" });
    return r.seqNo;
  }

  /** Revoke: the agent's API key stops authenticating immediately. */
  async revoke(agentDid: string): Promise<void> {
    await this.client.deleteAgent(this.orgDid, agentDid);
  }

  /** The signed report (+ the offline hash/signature check) and the activity count for a window. */
  async usageEvidence(fromMs: number, toMs: number): Promise<ReportEvidence & { activity_count: number; check: ReportCheck }> {
    const usage = createUsageReportClientFromSession(this.client, this.nodeUrl);
    const [report, count] = await Promise.all([
      usage.getOrgUsageReport({ orgDid: this.orgDid, fromMs, toMs }),
      usage.getOrgActivityCountForWindow(this.orgDid, fromMs, toMs),
    ]);
    return { ...reportEvidence(report), activity_count: count, check: verifyUsageReport(report) };
  }

  /** Every page of the org activity log for one pool (entries the contract tagged `custom.pool`). */
  async poolActivity(pool: string, fromMs: number, toMs: number) {
    const out = [];
    let before: number | undefined;
    for (let page = 0; page < 100; page++) {
      const r = await this.client.getActivityLog({ from_ms: fromMs, to_ms: toMs, before_seq: before, limit: 200, custom: { pool } });
      out.push(...r.entries);
      if (r.next_seq == null) return out;
      before = r.next_seq;
    }
    throw new Error("poolActivity: more than 100 pages; narrow the window");
  }
}
