// The real ports: the org admin's T3 session (server-side secp256k1 key from the environment) for
// contract execution and seat lifecycle, and stateless `invoke` / `discoverWhoami` for seat keys.
// Not unit-tested (every call is a testnet round trip); scripts/spike.ts exercises the same SDK
// calls stage by stage, and the routes are tested against fakes of these interfaces.
import { createOrgDataClientFromSession, discoverWhoami, getNodeUrl, invoke, setEnvironment } from "@terminal3/t3n-sdk";
import { openSession, type Session } from "../../t3/src/session.js";
import { SeatAdmin } from "../../t3/src/admin.js";
import type { ContractPort, OrgPort } from "./ports.js";

export interface T3Env {
  /** Org admin secp256k1 key (hex). Server-side only. */
  adminKey: string;
  orgDid?: string;
  /** Contract name as registered (`script_name`) and its canonical id (`contract_id`). */
  contractName: string;
  contractId: string;
  contractVersion: string;
}

/** `invoke` timeout: the egress cap is 30 s; leave room for the contract around it. */
const INVOKE_TIMEOUT_MS = 35_000;

export async function t3Ports(env: T3Env): Promise<{ contract: ContractPort; org: OrgPort; session: Session }> {
  const s = await openSession({ kind: "eth", privateKey: env.adminKey });
  const orgDid = env.orgDid || s.did;
  const admin = new SeatAdmin(s.client, orgDid, s.nodeUrl);
  setEnvironment("testnet");
  const baseUrl = getNodeUrl();
  const orgData = createOrgDataClientFromSession(s.client, s.nodeUrl);

  const contract: ContractPort = {
    admin: <T>(fn: string, input: Record<string, unknown>) =>
      s.client.executeAndDecode<T>({ script_name: env.contractName, script_version: env.contractVersion, function_name: fn, input }),
    seat: <T>(apiKey: string, fn: string, input: Record<string, unknown>, piiDid?: string) =>
      invoke<T>({
        apiKey,
        baseUrl,
        timeoutMs: INVOKE_TIMEOUT_MS,
        request: { contract_id: env.contractId, contract_version: env.contractVersion, function_name: fn, input, ...(piiDid ? { pii_did: piiDid } : {}) },
      }),
  };

  const org: OrgPort = {
    whoami: async (apiKey) => {
      const w = await discoverWhoami({ apiKey, baseUrl });
      return { did: w.did, owner: w.owner };
    },
    mint: (name, credits) => admin.mint(name, credits),
    assignOwner: (agent, member) => admin.assignOwner(agent, member),
    topUp: (agent, amount) => admin.topUp(agent, amount),
    revoke: (agent) => admin.revoke(agent),
    addOrgEdge: async (agentDid) => {
      // `chat` + `seat-status` only; the org edge never carries allowed_hosts (rejected there).
      await orgData.addDelegationGrants({
        orgDid,
        grants: ["chat", "seat-status"].map((fn) => ({ grantee: agentDid, contract_id: env.contractId, function: fn, scopes: [], version_req: "^1" })),
      });
    },
    usageEvidence: (from, to) => admin.usageEvidence(from, to),
    poolActivity: (pool, from, to) => admin.poolActivity(pool, from, to) as never,
  };
  return { contract, org, session: s };
}
