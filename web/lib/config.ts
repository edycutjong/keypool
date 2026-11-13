// Server-side configuration from the environment. Nothing here is read in the browser.
// Unset → the app serves its pages and /traction (empty) and answers every API route with 503
// `keypool_not_configured`: it never pretends to be live.
import type { ServerConfig } from "../../server/src/ports";
import type { T3Env } from "../../server/src/t3ports";

export interface Resolved {
  cfg: ServerConfig;
  t3: T3Env;
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

const need = (env: NodeJS.ProcessEnv, name: string): string => env[name] as string;

export function missing(env: NodeJS.ProcessEnv = process.env): string[] {
  return ["T3_API_KEY", "KEYPOOL_CONTRACT_NAME", "KEYPOOL_CONTRACT_ID", "KEYPOOL_CONTRACT_VERSION", "KEYPOOL_SESSION_SECRET", "KEYPOOL_PUBLIC_URL"].filter((k) => !env[k]);
}

export function resolve(env: NodeJS.ProcessEnv = process.env): Resolved | null {
  if (missing(env).length) return null;
  const secret = env.KEYPOOL_SESSION_SECRET as string;
  if (Buffer.byteLength(secret) < 32) return null;
  const contractId = env.KEYPOOL_CONTRACT_ID as string;
  return {
    cfg: {
      publicUrl: (env.KEYPOOL_PUBLIC_URL as string).replace(/\/+$/, ""),
      sessionSecret: secret,
      contractId,
      initialCredits: num(env.KEYPOOL_INITIAL_CREDITS, 1),
      followUpCredits: num(env.KEYPOOL_FOLLOWUP_CREDITS, 0),
      maxTopUp: num(env.KEYPOOL_MAX_TOPUP, 10),
      internalDids: (env.KEYPOOL_INTERNAL_DIDS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    },
    t3: {
      adminKey: need(env, "T3_API_KEY"),
      orgDid: env.T3_ORG_DID || undefined,
      contractName: env.KEYPOOL_CONTRACT_NAME as string,
      contractId,
      contractVersion: env.KEYPOOL_CONTRACT_VERSION as string,
    },
  };
}

export function publicConfig() {
  const r = resolve();
  return r
    ? { configured: true, network: "T3 testnet", contract: { name: r.t3.contractName, id: r.cfg.contractId, version: r.t3.contractVersion } }
    : { configured: false, network: "T3 testnet", missing: missing().length };
}
