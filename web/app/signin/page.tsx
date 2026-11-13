"use client";
import { useState } from "react";
import Link from "next/link";
import SignIn from "../../components/SignIn";
import { NotLive, useCfg } from "../../components/NotLive";

export default function SignInPage() {
  const [did, setDid] = useState<string | null>(null);
  const { cfg } = useCfg();
  return (
    <div className="wrap narrow">
      <h1>Sign in</h1>
      <p>Owners and members sign in the same way: an email code from Terminal 3, no wallet. Signing in creates a Terminal 3 testnet account for your email if you have none.</p>
      {cfg && !cfg.configured && <NotLive />}
      {cfg?.configured && !did ? <SignIn onSession={(s) => setDid(s.did)} /> : did && (
        <div className="card">
          <span className="stamp sealed land">Signed in</span>
          <p className="mono" style={{ marginTop: 12, wordBreak: "break-all" }}>{did.slice(0, 16)}…{did.slice(-4)}</p>
          <p>Open your invite link to claim a seat, or <Link href="/pool/new">create a pool</Link>.</p>
        </div>
      )}
    </div>
  );
}
