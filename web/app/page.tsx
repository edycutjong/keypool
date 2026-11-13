"use client";
import Link from "next/link";
import { NotLive, useCfg } from "../components/NotLive";

export default function Home() {
  const { cfg } = useCfg();
  return (
    <div className="wrap">
      {cfg && !cfg.configured && <NotLive />}
      <section className="hero">
        <span className="stamp sealed land">Sealed</span>
        <h1>Share one API key. Members never see it.</h1>
        <p>
          Paste your team&apos;s LLM key once. Each person signs in with just their email and gets their own capped seat that works with
          curl or any OpenAI-compatible client. Check one person out without changing the key.
        </p>
        <div className="actions">
          <Link className="btn" href="/pool/new">Create a pool</Link>
          <Link className="btn ghost" href="/traction">See usage evidence</Link>
        </div>
        <p className="muted" style={{ marginTop: 16 }}>I have an invite: open the link your owner sent you.</p>
      </section>
      <section>
        <h2>How it works</h2>
        <ol>
          <li>The owner signs in by email and pastes the key. It goes from the owner&apos;s browser into a Terminal 3 contract.</li>
          <li>The owner shares one invite link. Each member signs in by email code (no wallet) and gets a personal seat key.</li>
          <li>Members call <code>/p/&lt;pool&gt;/v1/chat/completions</code> with their seat key. The contract checks the member&apos;s cap, then makes the upstream call.</li>
          <li>Revoking a seat is designed to stop that person at the next call. The sealed key does not change. (Offline-tested; not yet run on testnet.)</li>
        </ol>
      </section>
      <section>
        <h2>What it is not</h2>
        <ul>
          <li>Testnet only: Terminal 3 credits here are test credits.</li>
          <li>Not streamed: replies arrive whole, within 30 s.</li>
          <li>&quot;Verified email&quot; means control of an inbox, not a unique human.</li>
          <li>Members never see the key, and Keypool&apos;s web server never receives it. It sits in a Terminal 3 contract-only map that Keypool&apos;s published contract uses for the upstream call; Keypool&apos;s T3 tenant account administers that map (it could read or replace the entry), and the key fingerprint is re-checked on every call. Your browser&apos;s Terminal 3 session is designed to be encrypted end to end by the Terminal 3 SDK; this site relays that traffic (Terminal 3 testnet does not accept browsers from other sites) and, by that design, cannot read it. That holds as long as the code this site serves you is the published code.</li>
          <li>You answer to your provider&apos;s terms on sharing a key.</li>
        </ul>
      </section>
    </div>
  );
}
