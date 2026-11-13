"use client";
import { use, useEffect, useRef, useState } from "react";
import type { Session } from "../../../../t3/src/session";
import SignIn from "../../../components/SignIn";
import Snippets from "../../../components/Snippets";
import { NotLive, useCfg } from "../../../components/NotLive";
import { api, contractCall, newNonce, sha256hex } from "../../../lib/browser";

type Step = "wait" | "run" | "done" | "fail";
const LABELS = ["claim your place", "seat agent minted and funded, owned by you", "allowed to reach the upstream host only", "key ready"];

interface Joined { ok?: boolean; api_key?: string; base_url?: string; models?: string[]; upstream_host?: string; member_grants?: unknown[]; error?: { message?: string } }

export default function Join({ params }: { params: Promise<{ pool: string }> }) {
  const { pool } = use(params);
  const { cfg } = useCfg();
  const [code, setCode] = useState("");
  const [steps, setSteps] = useState<Step[]>(["wait", "wait", "wait", "wait"]);
  const [joined, setJoined] = useState<Joined | null>(null);
  const [err, setErr] = useState("");
  const [started, setStarted] = useState(false);
  const [grant, setGrant] = useState<{ session: Session; grants: unknown } | null>(null);
  const lastSession = useRef<Session | null>(null);
  useEffect(() => {
    const h = window.location.hash.slice(1);
    if (h) setCode(h);
  }, []);
  async function retryGrant() {
    if (!grant) return;
    setErr("");
    let at = steps[2] === "done" ? 3 : 2; // resume at the step that failed
    try {
      if (at === 2) { mark(2, "run"); await grant.session.client.updateMemberDelegation(grant.grants as never); mark(2, "done"); at = 3; }
      mark(3, "run");
      await api("/api/join/confirm", { pool });
      mark(3, "done");
    } catch (e) { mark(at, "fail"); setErr(String((e as Error)?.message ?? e).slice(0, 240)); }
  }
  const mark = (i: number, s: Step) => setSteps((p) => p.map((x, k) => (k === i ? s : x)));

  async function run(session: Session) {
    lastSession.current = session;
    if (!cfg?.contract) { setStarted(true); setErr("This deployment has no contract configured; ask the owner to try again later."); return; }
    setStarted(true); setErr(""); setSteps(["wait", "wait", "wait", "wait"]);
    let at = 0;
    try {
      mark(0, "run");
      const nonce = newNonce();
      const claim = await contractCall<{ ok: boolean; code?: string; message?: string }>(session, cfg, "claim-seat", { code, nonce_hash: await sha256hex(nonce) });
      if (!claim.ok && claim.code !== "keypool_already_enrolled") throw new Error(claim.message ?? "This invite is not valid.");
      // An already-enrolled member needs a fresh ticket to get a cookie again.
      let ticketNonce = nonce;
      if (!claim.ok) { ticketNonce = newNonce(); await contractCall(session, cfg, "member-ticket", { pool, nonce_hash: await sha256hex(ticketNonce) }); }
      const s = await api("/api/session", { nonce: ticketNonce });
      if (s.status !== 200) throw new Error("Sign-in was not accepted by the server; try the link again.");
      mark(0, "done"); at = 1; mark(1, "run");
      // The claim went through: the invite code has done its job, take it out of the address bar.
      if (window.location.hash) history.replaceState(null, "", window.location.pathname);
      const j = await api<Joined>("/api/join", { pool, label: "" });
      if (j.status !== 200 || !j.body.ok || !j.body.api_key) throw new Error(j.body.error?.message ?? "Could not mint your seat.");
      mark(1, "done"); at = 2; mark(2, "run");
      setJoined(j.body); // the seat key is shown once: never hold it back behind the next step
      setGrant({ session, grants: j.body.member_grants });
      await session.client.updateMemberDelegation(j.body.member_grants as never);
      mark(2, "done"); at = 3; mark(3, "run");
      await api("/api/join/confirm", { pool });
      mark(3, "done");
    } catch (e) {
      mark(at, "fail");
      setErr(String((e as Error)?.message ?? e).slice(0, 240));
    }
  }

  return (
    <div className="wrap narrow">
      <h1>You&apos;re invited to a Keypool</h1>
      <p>Sign in with your email, get your own capped seat for the shared key. Best on the laptop where you code.</p>
      {cfg && !cfg.configured && <NotLive />}
      {cfg?.configured && !code && <div className="banner bad" role="alert">This link has no invite code. Ask the owner to send it again (the code sits after the # in the link).</div>}
      {cfg?.configured && code && !started && <SignIn onSession={run} hint="We email you a 6-digit code. You are creating a seat on Terminal 3 testnet; no wallet." />}
      {started && (
        <div className="card">
          <ul className="steps" aria-live="polite">
            {LABELS.map((l, i) => (
              <li key={l} className={steps[i] === "done" ? "done" : steps[i] === "fail" ? "fail" : "wait"}>
                <span className="tick" aria-hidden>{steps[i] === "done" ? "✓" : steps[i] === "fail" ? "✕" : steps[i] === "run" ? "…" : "·"}</span>
                <span>{l}<span className="sr"> — {steps[i]}</span></span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {joined?.api_key && (
        <div className="card">
          <span className="stamp sealed land">Seat active</span>
          <h2>Your seat key (shown once)</h2>
          <p>Copy it now. We do not keep it; if you lose it, ask the owner to re-issue your seat.</p>
          <Snippets baseUrl={joined.base_url ?? ""} apiKey={joined.api_key} model={joined.models?.[0] ?? "model"} />
          <p className="muted">Allowed models: {(joined.models ?? []).join(", ")}. Calls reach {joined.upstream_host} only. Replies are not streamed.</p>
        </div>
      )}
      {err && <div className="banner bad" role="alert">{err}
        {grant && (steps[2] === "fail" || steps[3] === "fail") && <div className="actions"><button onClick={retryGrant}>Try the last step again</button></div>}
        {!grant && started && lastSession.current && <div className="actions"><button onClick={() => lastSession.current && run(lastSession.current)}>Try again</button></div>}
      </div>}
    </div>
  );
}
