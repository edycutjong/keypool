"use client";
import { use, useCallback, useEffect, useState } from "react";
import type { Session } from "../../../../t3/src/session";
import SignIn from "../../../components/SignIn";
import { NotLive, useCfg } from "../../../components/NotLive";
import { api, ownerSession } from "../../../lib/browser";

interface Seat { idx: number; agent_did: string; status: string; req_today: number; tok_today: number; tok_month: number; calls_ok: number; days_active: number }
interface Pool { id: string; name: string; upstream_host: string; models: string[]; cap_req_day: number; cap_tok_day: number; cap_tok_month: number; killed: boolean; fp: string; fp_ok: boolean; upstream_state: string; tok_month_total: number }
interface Status { pool?: Pool; seats?: Seat[]; activity_7d_by_seat?: Record<string, number>; activity_error?: string | null }

export default function PoolPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { cfg } = useCfg();
  const [st, setSt] = useState<Status | null>(null);
  const [needSignIn, setNeed] = useState(false);
  const [invite, setInvite] = useState("");
  const [confirm, setConfirm] = useState<Seat | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const r = await api<Status>(`/api/pools/${id}`);
    if (r.status === 200) { setSt(r.body); setNeed(false); } else if (r.status === 401 || r.status === 403) setNeed(true); else setErr(`Could not load the pool (${r.status}).`);
  }, [id]);
  useEffect(() => { if (cfg?.configured) load(); }, [cfg, load]);

  async function signedIn(s: Session) {
    if (!cfg) return;
    const r = await ownerSession(s, cfg, id);
    if (r.status !== 200) { setErr("This account is not the pool's owner."); return; }
    await load();
  }
  async function act(a: string, body: Record<string, unknown> = {}) {
    setErr("");
    const r = await api<{ url?: string; error?: { message?: string } }>(`/api/pools/${id}/${a}`, body);
    if (r.status !== 200) setErr(r.body.error?.message ?? `Refused (${r.status}).`);
    else if (r.body.url) setInvite(r.body.url);
    setConfirm(null);
    await load();
  }

  const p = st?.pool;
  return (
    <div className="wrap">
      <h1>{p?.name ?? "Pool"}</h1>
      {cfg && !cfg.configured && <NotLive />}
      {needSignIn && <div className="narrow"><p>Sign in as the pool&apos;s owner to continue.</p><SignIn onSession={signedIn} /></div>}
      {p && (
        <div className="two-col">
          <aside className="card" aria-label="Key rack">
            <span className={`stamp ${p.fp_ok && !p.killed ? "sealed" : "out"}`}>{p.killed ? "Pool stopped" : p.fp_ok ? "Sealed" : "Check key"} · fp {p.fp?.slice(0, 8)}</span>
            <p className="mono" style={{ marginTop: 12 }}>{p.upstream_host}</p>
            <p className="muted">Models: {p.models.join(", ")}</p>
            <p className="muted">Per seat/day: {p.cap_req_day} requests · {p.cap_tok_day.toLocaleString()} tokens. Pool/month: {p.tok_month_total.toLocaleString()} of {p.cap_tok_month.toLocaleString()} tokens (Keypool&apos;s count, not T3-signed).</p>
            {p.upstream_state !== "ok" && <div className="banner bad" role="alert">Upstream state: {p.upstream_state}. Re-seal a working key if the provider rejected it.</div>}
            <div className="actions">
              <button onClick={() => act("invite", { seats: 10, ttl_hours: 72 })}>New invite link</button>
              {p.killed ? <button className="ghost" onClick={() => act("unkill")}>Resume pool</button> : <button className="danger" onClick={() => act("kill")}>Stop pool</button>}
            </div>
            {invite && <pre tabIndex={0} style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", marginTop: 12 }}>{invite}</pre>}
          </aside>
          <section aria-label="Register">
            <div className="scroll">
              <table className="table">
                <thead><tr><th>Seat</th><th>Calls today</th><th>Tokens today</th><th>Days active</th><th>7-day log rows</th><th>Status</th><th></th></tr></thead>
                <tbody>
                  {(st?.seats ?? []).map((s) => (
                    <tr key={s.agent_did}>
                      <td><span className="fob">{String(s.idx).padStart(2, "0")}</span></td>
                      <td>{s.req_today} / {p.cap_req_day}</td>
                      <td>{s.tok_today.toLocaleString()} / {p.cap_tok_day.toLocaleString()}</td>
                      <td>{s.days_active}</td>
                      <td>{st?.activity_7d_by_seat?.[String(s.idx)] ?? 0}</td>
                      <td>{s.status === "revoked" ? <span className="stamp out">Checked out</span> : <span className="muted">{s.status}</span>}</td>
                      <td>{s.status !== "revoked" && <button className="ghost" onClick={() => setConfirm(s)}>Check out</button>}</td>
                    </tr>
                  ))}
                  {!st?.seats?.length && <tr><td colSpan={7} className="muted">No seats yet. Share an invite link.</td></tr>}
                </tbody>
              </table>
            </div>
            {st?.activity_error && <p className="muted">Activity log unavailable right now.</p>}
          </section>
        </div>
      )}
      {confirm && (
        <div className="sheet" role="dialog" aria-modal="true" aria-label={`Check out seat ${confirm.idx}`}>
          <p><strong>Check out seat {String(confirm.idx).padStart(2, "0")}?</strong> Their key stops now. Other seats are unaffected. The sealed key does not change.</p>
          <div className="actions">
            <button className="danger" onClick={() => act("revoke", { agent_did: confirm.agent_did })}>Check out seat</button>
            <button className="ghost" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
      {err && <div className="banner bad" role="alert">{err}</div>}
    </div>
  );
}
