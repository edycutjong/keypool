"use client";
import { useState } from "react";
import Link from "next/link";
import type { Session } from "../../../../t3/src/session";
import SignIn from "../../../components/SignIn";
import { NotLive, useCfg } from "../../../components/NotLive";
import { api, contractCall, ownerSession } from "../../../lib/browser";

const UPSTREAMS = {
  qwen: { label: "Qwen DashScope (intl)", host: "dashscope-intl.aliyuncs.com", path: "/compatible-mode/v1", models: "qwen3.8-flash" },
  openai: { label: "OpenAI-compatible host", host: "api.openai.com", path: "/v1", models: "gpt-4o-mini" },
} as const;

export default function NewPool() {
  const { cfg } = useCfg();
  const [session, setSession] = useState<Session | null>(null);
  const [kind, setKind] = useState<keyof typeof UPSTREAMS>("qwen");
  const [name, setName] = useState("");
  const [host, setHost] = useState<string>(UPSTREAMS.qwen.host);
  const [path, setPath] = useState<string>(UPSTREAMS.qwen.path);
  const [models, setModels] = useState<string>(UPSTREAMS.qwen.models);
  const [capReq, setCapReq] = useState(100);
  const [capTok, setCapTok] = useState(200_000);
  const [capMonth, setCapMonth] = useState(2_000_000);
  const [terms, setTerms] = useState(false);
  const [pool, setPool] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [fp, setFp] = useState<string | null>(null);
  const [invite, setInvite] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function guard(f: () => Promise<void>) {
    setBusy(true); setErr("");
    try { await f(); } catch (e) { setErr(String((e as Error)?.message ?? e).slice(0, 240)); } finally { setBusy(false); }
  }
  const pick = (k: keyof typeof UPSTREAMS) => { setKind(k); setHost(UPSTREAMS[k].host); setPath(UPSTREAMS[k].path); setModels(UPSTREAMS[k].models); };

  const create = (e: React.FormEvent) => { e.preventDefault(); guard(async () => {
    if (!session || !cfg) return;
    const r = await contractCall<{ pool?: string }>(session, cfg, "create-pool", {
      name: name.trim(), upstream_host: host.trim().toLowerCase(), base_path: path.trim(),
      models: models.split(",").map((m) => m.trim()).filter(Boolean), max_tokens: 1024, cap_req_day: capReq, cap_tok_day: capTok, cap_tok_month: capMonth,
    });
    if (!r?.pool) throw new Error("The contract refused this pool.");
    setPool(r.pool);
  }); };

  const seal = () => guard(async () => {
    if (!session || !cfg || !pool) return;
    // The key goes from this tab to the contract over the T3 session; it is never sent to our server.
    const r = await contractCall<{ fp: string }>(session, cfg, "seal-key", { pool, key: key.trim() });
    setKey("");
    setFp(r.fp);
    await makeInvite();
  });
  async function makeInvite() {
    if (!session || !cfg || !pool) return;
    const s = await ownerSession(session, cfg, pool);
    if (s.status !== 200) throw new Error("Sealed, but the owner session was refused; try again or open the pool page and sign in again.");
    const inv = await api<{ url?: string }>(`/api/pools/${pool}/invite`, { seats: 10, ttl_hours: 72 });
    if (!inv.body.url) throw new Error("Sealed, but the invite could not be created; try again or open the pool page.");
    setInvite(inv.body.url);
  }
  const [copied, setCopied] = useState(false);
  const copyInvite = async () => { await navigator.clipboard?.writeText(invite ?? "").catch(() => undefined); setCopied(true); setTimeout(() => setCopied(false), 1500); };

  const share = async () => {
    if (!invite) return;
    const text = `Join our Keypool: sign in with your email and get your own capped API seat. Open it on the laptop where you code: ${invite}`;
    try { if (navigator.share) { await navigator.share({ text }); return; } } catch { /* fall through */ }
    await navigator.clipboard?.writeText(text).catch(() => undefined);
  };

  return (
    <div className="wrap narrow">
      <h1>Create a pool</h1>
      {cfg && !cfg.configured && <NotLive />}
      {cfg?.configured && !session && <SignIn onSession={(s) => setSession(s)} />}
      {session && !pool && (
        <form onSubmit={create} className="card">
          <label htmlFor="n">Pool name</label>
          <input id="n" required maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          <label htmlFor="u">Upstream</label>
          <select id="u" value={kind} onChange={(e) => pick(e.target.value as keyof typeof UPSTREAMS)}>
            {Object.entries(UPSTREAMS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <div className="row two">
            <div><label htmlFor="h">Host</label><input id="h" className="mono" required value={host} onChange={(e) => setHost(e.target.value)} readOnly={kind === "qwen"} /></div>
            <div><label htmlFor="p">Base path</label><input id="p" className="mono" required value={path} onChange={(e) => setPath(e.target.value)} readOnly={kind === "qwen"} /></div>
          </div>
          <label htmlFor="m">Allowed models (comma separated)</label>
          <input id="m" className="mono" required value={models} onChange={(e) => setModels(e.target.value)} />
          <div className="row two">
            <div><label htmlFor="cr">Per-seat requests / day</label><input id="cr" type="number" min={1} value={capReq} onChange={(e) => setCapReq(Number(e.target.value))} /></div>
            <div><label htmlFor="ct">Per-seat tokens / day</label><input id="ct" type="number" min={1} value={capTok} onChange={(e) => setCapTok(Number(e.target.value))} /></div>
          </div>
          <label htmlFor="cm">Pool tokens / month</label>
          <input id="cm" type="number" min={1} value={capMonth} onChange={(e) => setCapMonth(Number(e.target.value))} />
          <label style={{ display: "flex", gap: 10, alignItems: "flex-start", fontWeight: 400, minHeight: 44 }}>
            <input type="checkbox" required checked={terms} onChange={(e) => setTerms(e.target.checked)} style={{ width: 24, minHeight: 24, marginTop: 10 }} />
            <span>I&apos;m allowed to share this key under my provider&apos;s terms and I answer to them.</span>
          </label>
          <p className="muted">Caps are soft under concurrent calls. Also set a spend limit at your provider if it offers one.</p>
          <div className="actions"><button disabled={busy || !terms}>{busy ? "Creating…" : "Create pool"}</button></div>
        </form>
      )}
      {session && pool && !fp && (
        <div className="card">
          <span className="stamp exposed">Exposed until sealed</span>
          <h2>Paste the key once</h2>
          <label htmlFor="k">Upstream API key</label>
          <textarea id="k" className="key" rows={3} autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} />
          <p className="muted">Sent from this browser straight to the Terminal 3 contract over an encrypted session. Keypool&apos;s server does not receive it.</p>
          <div className="actions"><button onClick={seal} disabled={busy || key.trim().length < 8}>{busy ? "Sealing…" : "Seal key"}</button></div>
        </div>
      )}
      {fp && (
        <div className="card">
          <span className="stamp sealed land">Sealed · fp {fp.slice(0, 8)}</span>
          {invite ? (
            <>
              <h2>Invite your people</h2>
              <p>Valid 72 hours, up to 10 seats. The code sits after the # so it never reaches a server log.</p>
              <pre tabIndex={0} style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{invite}</pre>
              <div className="actions">
                <button onClick={share}>Share</button>
                <button className="ghost" onClick={copyInvite}>{copied ? "Copied ✓" : "Copy link"}</button>
                <Link className="btn ghost" href={`/pool/${pool}`}>Open the pool</Link>
              </div>
            </>
          ) : (
            <>
              <p>{busy ? "Making the invite…" : "The key is sealed. The invite is not made yet."}</p>
              <div className="actions"><button onClick={() => guard(makeInvite)} disabled={busy}>Make the invite</button>{pool && <Link className="btn ghost" href={`/pool/${pool}`}>Open the pool</Link>}</div>
            </>
          )}
        </div>
      )}
      {err && <div className="banner bad" role="alert">{err}</div>}
    </div>
  );
}
