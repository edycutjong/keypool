import Link from "next/link";
import { publicConfig } from "../../lib/config";
import { readSnapshots } from "../../lib/evidence";

export const dynamic = "force-dynamic";
export const metadata = { title: "Keypool — links for judges" };

export default function Judge() {
  const cfg = publicConfig();
  const last = readSnapshots().at(-1);
  return (
    <div className="wrap narrow">
      <h1>For judges</h1>
      <p>Share one LLM API key with your team: each member signs in by email, gets their own capped Terminal 3 agent, and never sees the key.</p>
      <h2>Look around in a minute</h2>
      <ol>
        <li><a href="https://youtu.be/qk-81MxXc9A">Watch the demo</a> (2:50).</li>
        <li><Link href="/pool/new">Open Create a pool</Link>. The page runs a Terminal 3 testnet handshake from your browser and shows how long the handshake took.</li>
        <li><a href="/api/report">Open the live report</a>. It reads the seat list from the contract, which is why it can say zero.</li>
      </ol>
      <h2>What has run on testnet</h2>
      <ul>
        <li>Contract: {cfg.configured && "contract" in cfg && cfg.contract ? <code>{cfg.contract.id} · version {cfg.contract.version}</code> : "not deployed on this host yet"}. Its registration and WASM hash are in <a href="https://github.com/edycutjong/keypool/blob/main/evidence/spike-deploy.json">spike-deploy.json</a>.</li>
        <li>Terminal 3 handshakes from Node, through our relay, and from the browser.</li>
        <li>Latest usage evidence: {last ? <code>evidence/usage/{last.file}</code> : "none yet"} (<Link href="/traction">traction page</Link>).</li>
      </ul>
      <h2>What has not</h2>
      <ul>
        <li>The owner and member flow (seal a key, join, call, revoke) has not run on testnet. Its contract and API logic are tested offline against fakes (134 unit tests in total); the real SDK calls are not.</li>
        <li>There is no signed usage report yet. Terminal 3 returns <code>not_org_admin</code> for our tenant.</li>
        <li>Keypool&apos;s own tenant account administers the sealed map, so it could read or replace a key.</li>
      </ul>
      <p>Repo: <a href="https://github.com/edycutjong/keypool">github.com/edycutjong/keypool</a> · Settings check: <a href="/api/config">/api/config</a></p>
      <p className="muted">Network: {cfg.network}. Nothing here is mainnet.</p>
    </div>
  );
}
