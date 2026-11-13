"use client";
import { useEffect, useRef, useState } from "react";
import type { Session } from "../../t3/src/session";
import { signIn, warm } from "../lib/browser";

type Stage = "email" | "connecting" | "code" | "verifying" | "error";

/** Email → 6-digit code → a T3 session. No wallet. The session lives in this tab's memory only. */
export default function SignIn({ onSession, hint }: { onSession: (s: Session, email: string) => void; hint?: string }) {
  const [stage, setStage] = useState<Stage>("email");
  const [email, setEmail] = useState("");
  const [cells, setCells] = useState<string[]>(Array(6).fill(""));
  const [msg, setMsg] = useState("");
  const [ready, setReady] = useState<number | null | false>(null);
  const resolveCode = useRef<((c: string) => void) | null>(null);
  const refs = useRef<Array<HTMLInputElement | null>>([]);

  // Warm the T3 client (WASM + trust anchor) while the person types, so the code arrives sooner.
  useEffect(() => {
    warm().then((ms) => setReady(ms), () => setReady(false));
  }, []);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setStage("connecting");
    setMsg("");
    setCells(Array(6).fill(""));
    try {
      const s = await signIn(email.trim(), () => new Promise<string>((res) => { resolveCode.current = res; setStage("code"); setTimeout(() => refs.current[0]?.focus(), 50); }));
      onSession(s, email.trim());
    } catch (err) {
      setCells(Array(6).fill(""));
      setStage("error");
      setMsg(String((err as Error)?.message ?? err).slice(0, 200));
    }
  }

  function put(i: number, v: string) {
    let d = v.replace(/\D/g, "");
    if (d.length >= 6) {
      // paste or the phone's one-time-code autofill: the whole code arrives in one cell
      const next = Array(6).fill("").map((_, k) => d[k] ?? "");
      setCells(next);
      submit(next.join(""));
      return;
    }
    // 2–5 digits pasted: spread them forward from this cell; typing over a filled cell keeps the digit just typed
    const typedOver = d.length === 2 && cells[i] !== "";
    const digits = typedOver ? [d.slice(-1)] : d.split("");
    const next = [...cells];
    digits.forEach((x, k) => { if (i + k < 6) next[i + k] = x; });
    if (!d) next[i] = "";
    setCells(next);
    const to = Math.min(i + Math.max(digits.length, 1), 5);
    if (d) refs.current[to]?.focus();
    if (next.every(Boolean)) submit(next.join(""));
  }

  function submit(code: string) {
    setStage("verifying");
    resolveCode.current?.(code);
  }

  return (
    <div className="card" aria-live="polite">
      {(stage === "email" || stage === "connecting" || stage === "error") && (
        <form onSubmit={start}>
          <label htmlFor="kp-email">Your email</label>
          <input id="kp-email" type="email" inputMode="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} disabled={stage === "connecting"} />
          <p className="muted" style={{ marginTop: 8 }}>{hint ?? "We email you a 6-digit code. Verified email via Terminal 3 (testnet). No wallet."}</p>
          <div className="actions">
            <button type="submit" disabled={stage === "connecting"}>{stage === "connecting" ? "Sending code…" : "Email me a code"}</button>
          </div>
          <p className="muted" role="status" style={{ marginTop: 8 }}>{ready === null ? "Connecting to Terminal 3 testnet…" : ready === false ? "Could not reach Terminal 3 testnet from this browser; sign-in may fail." : `Terminal 3 testnet reachable (handshake ${ready} ms).`}</p>
        </form>
      )}
      {(stage === "code" || stage === "verifying") && (
        <div>
          <label htmlFor="kp-otp-0">6-digit code sent to {email}</label>
          <div className="otp">
            {cells.map((c, i) => (
              <input
                key={i}
                id={`kp-otp-${i}`}
                ref={(el) => { refs.current[i] = el; }}
                value={c}
                inputMode="numeric"
                autoComplete={i === 0 ? "one-time-code" : "off"}
                aria-label={i === 0 ? `Digit 1 of 6, code sent to ${email}` : `Digit ${i + 1}`}
                onChange={(e) => put(i, e.target.value)}
                onKeyDown={(e) => { if (e.key === "Backspace" && !cells[i] && i > 0) refs.current[i - 1]?.focus(); }}
                disabled={stage === "verifying"}
              />
            ))}
          </div>
          <p className="muted" style={{ marginTop: 8 }}>{stage === "verifying" ? "Checking the code…" : "Type or paste it; it submits itself."}</p>
          {stage === "code" && <div className="actions"><button type="button" className="ghost" onClick={() => window.location.reload()}>Wrong email? Start again</button></div>}
        </div>
      )}
      {stage === "error" && <div className="banner bad" role="alert" style={{ marginTop: 12 }}>Sign-in did not finish: {msg || "unknown error"}. A wrong or expired code ends the attempt: check the address and ask for a new code.</div>}
    </div>
  );
}
