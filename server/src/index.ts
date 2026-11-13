// One router for every API path, so a Next.js catch-all route (or any Fetch-API host) mounts it
// with a single line. Internal faults never echo their message: it can carry T3 or upstream detail.
import type { ContractPort, OrgPort, ServerConfig } from "./ports.js";
import { Proxy } from "./proxy.js";
import { postSession } from "./session.js";
import { postJoin, postJoinConfirm } from "./join.js";
import { getPool, postOwner } from "./owner.js";
import { getReport } from "./report.js";
import { err } from "./http.js";

export * from "./ports.js";
export { Proxy, envelopeToResponse, emulateStream } from "./proxy.js";
export { summarise } from "./report.js";
export { sign, verify } from "./session.js";

export interface Deps {
  contract: ContractPort;
  org: OrgPort;
  cfg: ServerConfig;
  proxy?: Proxy;
  log?: (msg: string) => void;
}

const OWNER_ACTS = new Set(["revoke", "reissue", "kill", "unkill", "caps", "invite", "topup"]);

export function createRouter(d: Deps): (req: Request) => Promise<Response> {
  if (Buffer.byteLength(d.cfg.sessionSecret ?? "") < 32) throw new Error("createRouter: sessionSecret must be at least 32 bytes");
  const proxy = d.proxy ?? new Proxy(d.contract, d.org);
  const log = d.log ?? (() => {});
  return async (req) => {
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    const parts = path.split("/").filter(Boolean);
    const m = req.method.toUpperCase();
    try {
      // /p/<pool>/v1/chat/completions · /p/<pool>/v1/models
      if (parts[0] === "p" && parts[2] === "v1") {
        const pool = parts[1];
        const rest = parts.slice(3).join("/");
        if (rest === "chat/completions" && m === "POST") return await proxy.chat(req, pool);
        if (rest === "models" && m === "GET") return await proxy.models(req, pool);
        return err(404, "keypool_not_found", "Keypool serves POST chat/completions and GET models only (non-streaming).");
      }
      if (parts[0] === "api") {
        const [, a, b, c] = parts;
        if (a === "session" && !b && m === "POST") return await postSession(req, d.contract, d.cfg);
        if (a === "join" && !b && m === "POST") return await postJoin(req, d.contract, d.org, d.cfg);
        if (a === "join" && b === "confirm" && m === "POST") return await postJoinConfirm(req, d.contract, d.cfg);
        if (a === "report" && !b && m === "GET") return await getReport(req, d.contract, d.org, d.cfg);
        if (a === "pools" && b && !c && m === "GET") return await getPool(req, b, d.contract, d.org, d.cfg);
        if (a === "pools" && b && c && OWNER_ACTS.has(c) && m === "POST") return await postOwner(req, b, c as never, d.contract, d.org, d.cfg);
      }
      return err(404, "keypool_not_found", "No such route.");
    } catch (e) {
      // Log the class and the route only; T3 / contract messages can quote request data.
      const msg = String((e as Error)?.message ?? "");
      // Contract caller checks surface as WIT errors ("forbidden: …", "unknown pool …").
      if (/\bforbidden\b/i.test(msg)) return err(403, "keypool_forbidden", "Not allowed for this account.");
      if (/\bunknown (pool|seat)\b/i.test(msg)) return err(404, "keypool_not_found", "Unknown pool or seat.");
      log(`keypool_internal ${m} ${parts.slice(0, 2).join("/")}: ${(e as Error)?.name ?? "Error"}`);
      return err(500, "keypool_internal", "Keypool hit an internal error.");
    }
  };
}
