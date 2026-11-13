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
      <ul>
        <li><Link href="/traction">/traction</Link>: external members and signed usage reports.</li>
        <li>Latest evidence file: {last ? <code>evidence/usage/{last.file}</code> : "none yet"}.</li>
        <li>Contract: {cfg.configured && "contract" in cfg && cfg.contract ? <code>{cfg.contract.id} · version {cfg.contract.version}</code> : "not deployed on this host yet"}.</li>
        <li>Repo: <a href="https://github.com/edycutjong/keypool">github.com/edycutjong/keypool</a> (private until submission).</li>
        <li><a href="/api/config">/api/config</a>: whether this deployment is live.</li>
      </ul>
      <p className="muted">Network: {cfg.network}. Nothing here is mainnet.</p>
    </div>
  );
}
