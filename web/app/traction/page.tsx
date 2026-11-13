import Link from "next/link";
import { readSnapshots } from "../../lib/evidence";

export const dynamic = "force-dynamic";
export const metadata = { title: "Keypool traction — signed usage evidence" };

const REPO = "https://github.com/edycutjong/keypool";

export default function Traction() {
  const snaps = readSnapshots();
  const last = snaps.at(-1);
  const t = last?.traction;
  const fig = (label: string, v: number | undefined) => (
    <div className="fig"><b>{v === undefined ? "—" : v.toLocaleString()}</b><span>{label}</span></div>
  );
  return (
    <div className="wrap">
      <h1>Traction</h1>
      <p className="muted">Every number on this page comes from a file committed under <code>evidence/usage/</code> in the repo, written by the repo&apos;s usage-snapshot script (run daily once members exist; none has run yet). This page shows counts only; the linked evidence files hold Terminal 3&apos;s signed report with emails redacted. Team and test accounts are excluded and counted separately.</p>
      {!last && <div className="banner" role="status"><strong>No evidence recorded yet.</strong> The first daily snapshot appears here once the first pool has real members. A dash means &quot;not measured&quot;, not zero.</div>}
      <div className="figs">
        {fig("external members registered (seat minted)", t?.registered)}
        {fig("active (≥ 1 completed call)", t?.active)}
        {fig("repeat (≥ 2 distinct UTC days)", t?.repeat)}
        {fig("active in the last 7 days", t?.active_7d)}
      </div>
      {last && (
        <p className="muted">
          Latest snapshot {last.recorded_at} · {t?.calls_ok.toLocaleString()} successful calls · team/test seats excluded: {t?.internal_excluded} · Terminal 3 activity count for the window (org-wide, includes team accounts): {last.activity_count ?? "not returned"}.
        </p>
      )}
      <h2>Signed usage reports</h2>
      <div className="scroll">
        <table className="table">
          <thead><tr><th>Date</th><th>Report sha256</th><th>Hash matches</th><th>Signature recovers node</th><th>Evidence</th></tr></thead>
          <tbody>
            {[...snaps].reverse().map((s) => (
              <tr key={s.file}>
                <td>{s.date}</td>
                <td className="mono">{s.report_sha256.slice(0, 16)}…</td>
                <td>{s.signature_check?.payload_hash_ok === undefined ? "n/a" : s.signature_check.payload_hash_ok ? "yes" : "NO"}</td>
                <td>{s.signature_check?.sig_ok == null ? "not checked" : s.signature_check.sig_ok ? "yes" : "NO"}</td>
                <td><a href={`${REPO}/blob/main/evidence/usage/${s.file}`}>{s.file}</a></td>
              </tr>
            ))}
            {!snaps.length && <tr><td colSpan={5} className="muted">No reports yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <h2>How to verify</h2>
      <ol>
        <li>Open a dated file in <code>evidence/usage/</code> (the repo is private until submission; judges get access with the submission).</li>
        <li>Hash the decoded <code>report</code> bytes: it must equal <code>report_sha256</code>. The signature is Terminal 3&apos;s, exactly as returned.</li>
        <li>This check proves the bytes were not edited after T3 signed them. It does not check that the signing node belongs to the T3 node set.</li>
      </ol>
      <p className="muted">Terminal 3 <strong>testnet</strong>. &quot;Verified email&quot; means control of an inbox, not a unique person. <Link href="/judge">Judge links</Link></p>
    </div>
  );
}
