"use client";
import { useEffect, useState } from "react";
import { loadCfg, type Cfg } from "../lib/browser";

/** Loads /api/config. While the deployment has no T3 developer key the product pages say so. */
export function useCfg(): { cfg: Cfg | null; err: boolean } {
  const [cfg, setCfg] = useState<Cfg | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => { loadCfg().then(setCfg, () => setErr(true)); }, []);
  return { cfg, err };
}

export function NotLive() {
  return (
    <div className="banner" role="status">
      <strong>Not live yet.</strong> This deployment has no Terminal 3 developer key configured, so sign-in, pools and seats are switched off.
      The pages and the public <a href="/traction">traction</a> view work; nothing here has been used by anyone yet.
    </div>
  );
}
