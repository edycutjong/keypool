import { readFileSync } from "node:fs";
import path from "node:path";
import Link from "next/link";
import { publicConfig } from "../../lib/config";
import { readSnapshots } from "../../lib/evidence";
import s from "./judge.module.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "Keypool: for judges" };

const REPO = "https://github.com/edycutjong/keypool";
const FILE = `${REPO}/blob/main`;

/** One committed evidence record. Unreadable → null, and the row keeps its link but shows no value. */
function record<T>(name: string): Partial<T> | null {
  for (const dir of [path.join(process.cwd(), "..", "evidence"), path.join(process.cwd(), "evidence")]) {
    try {
      return JSON.parse(readFileSync(path.join(dir, name), "utf8")) as Partial<T>;
    } catch {
      /* try the next place */
    }
  }
  return null;
}
const day = (iso?: string) => iso?.slice(0, 10);
const facts = (...parts: (string | false | undefined | null)[]) => parts.filter(Boolean).join(" · ");

// Optional live read. It runs only on a full page load of a configured host; without it the
// sentence in the page stands as written. Any unexpected reply shows the failure text, never a number.
const LIVE = `(function(){
  var el=document.getElementById("live-read");if(!el||!window.fetch||!window.AbortController)return;
  var c=new AbortController(),t=setTimeout(function(){c.abort()},15000);
  el.textContent="Reading the seat list from the testnet contract\\u2026";
  fetch("/api/report",{signal:c.signal}).then(function(r){if(!r.ok)throw 0;return r.json()}).then(function(j){
    var a=j.traction.registered,b=j.traction.calls_ok,v=j.contract_version;
    if(!Number.isInteger(a)||!Number.isInteger(b)||typeof v!=="string")throw 0;
    el.textContent="Read for this visit from contract version "+v+" on testnet: "+a+" external member"+(a===1?"":"s")+" with a seat, "+b+" completed call"+(b===1?"":"s")+". The reply can be up to two minutes old.";
  }).catch(function(){el.textContent="The live read did not answer this time, so there is no number here. Open the report to try again."}).finally(function(){clearTimeout(t)});
})();`;

export default function Judge() {
  const cfg = publicConfig();
  const last = readSnapshots().at(-1);
  const deploy = record<{ contract_id: number; version: string; wasm_sha256: string; recorded_at: string }>("spike-deploy.json");
  const admin = record<{ recorded_at: string }>("spike-admin.json");
  const node = record<{ ms: { handshake: number }; recorded_at: string }>("spike-handshake.json");
  const relay = record<{ ms: number; recorded_at: string }>("relay-handshake.json");
  const contract = facts(deploy?.contract_id !== undefined && `id ${deploy.contract_id}`, deploy?.version && `version ${deploy.version}`);
  const ms = (v?: number) => v !== undefined && `${v} ms`;

  const proof: { what: string; value?: string; note: string; links: [string, string][] }[] = [
    {
      what: "Contract on testnet",
      value: facts(contract, day(deploy?.recorded_at)),
      note: "The record also lists the maps and the init result.",
      links: [["spike-deploy.json", `${FILE}/evidence/spike-deploy.json`]],
    },
    { what: "Handshake from Node", value: facts(ms(node?.ms?.handshake), day(node?.recorded_at)), note: "Straight to the testnet node.", links: [["spike-handshake.json", `${FILE}/evidence/spike-handshake.json`]] },
    { what: "Handshake through our relay", value: facts(ms(relay?.ms), day(relay?.recorded_at)), note: "From Node, through the deployed site.", links: [["relay-handshake.json", `${FILE}/evidence/relay-handshake.json`]] },
    { what: "Handshake from a browser", value: "3060 ms", note: "On the live Create a pool page. Click 2 above repeats it in yours.", links: [["Screenshot", `${FILE}/docs/sign-in.png`]] },
    { what: "Admin session", value: day(admin?.recorded_at), note: "Opened with the tenant's own key, not an email code.", links: [["spike-admin.json", `${FILE}/evidence/spike-admin.json`]] },
    {
      what: "134 unit tests",
      value: "contract 66 · server 49 · T3 layer 12 · web 7",
      note: "All offline, against fakes and fixtures. CI runs them on every push to main.",
      links: [["CI runs", `${REPO}/actions/workflows/ci.yml`], ["What they cover", `${REPO}#-testing--ci`]],
    },
    { what: "Releases", note: "Versions of the repo. The contract has its own version.", links: [["Releases page", `${REPO}/releases`]] },
  ];

  return (
    <div className={`wrap ${s.page}`}>
      <header className={s.head}>
        <div>
          <h1 className={s.h1}>For judges</h1>
          <p className={s.claim}>Share one LLM API key with your team: each member signs in by email, gets their own capped Terminal 3 agent, and never sees the key.</p>
        </div>
        <dl className={s.tag}>
          <div><dt>Stage</dt><dd>Early build{last ? "" : ", no outside users"}</dd></div>
          <div><dt>Network</dt><dd>{cfg.network}, not mainnet</dd></div>
          <div><dt>This site uses</dt><dd>{cfg.configured && "contract" in cfg && cfg.contract ? <>contract version {cfg.contract.version} <a href="/api/config">(settings)</a></> : "no contract: not deployed on this host yet"}</dd></div>
        </dl>
      </header>

      <section className={s.desk} aria-labelledby="minute">
        <h2 id="minute" className={s.h2}>Start with three clicks</h2>
        <ol className={s.rack}>
          <li>
            <span className={s.fob} aria-hidden="true">1</span>
            <h3>See it</h3>
            <p>The demo video runs 2:50 and opens on YouTube. If you only have a minute, start with 2.</p>
            <a className="btn" href="https://youtu.be/qk-81MxXc9A">Watch the demo</a>
          </li>
          <li>
            <span className={s.fob} aria-hidden="true">2</span>
            <h3>Run a handshake</h3>
            <p>The page opens a real Terminal 3 testnet handshake from your browser and shows how long it took. No sign-in needed.</p>
            <Link className="btn" href="/pool/new">Open Create a pool</Link>
          </li>
          <li>
            <span className={s.fob} aria-hidden="true">3</span>
            <h3>Read the contract</h3>
            <p>The report reads the seat list from the testnet contract, live. That is why it can say zero.</p>
            <a className="btn" href="/api/report">Open the live report</a>
          </li>
        </ol>
        <p id="live-read" className={s.live} role="status" suppressHydrationWarning dangerouslySetInnerHTML={{ __html: cfg.configured ? "The report is JSON. Look for <code>traction.registered</code>: external members with a seat." : "This host has no testnet credentials, so the handshake and the report are switched off here. Both run on keypool.edycu.dev." }} />
        {cfg.configured && <script dangerouslySetInnerHTML={{ __html: LIVE }} />}
      </section>

      <section aria-labelledby="status">
        <h2 id="status" className={s.h2}>Where it stands</h2>
        <div className={s.ledger}>
          <div>
            <h3><span className="stamp sealed">Has run on testnet</span></h3>
            <ul>
              <li><strong>The contract.</strong> Registered{contract && <> as {contract.replace(" · ", ", ")}</>}, its maps set up and <code>init</code> run.</li>
              <li><strong>The seat list.</strong> The live site reads it from the contract with <code>seat-export</code>.</li>
              <li><strong>The admin session.</strong> Opened with Keypool&apos;s tenant key.</li>
              <li><strong>Handshakes.</strong> From Node, through our relay, and from a browser.</li>
            </ul>
          </div>
          <div>
            <h3><span className="stamp out">Has not run on testnet</span></h3>
            <ul>
              <li><strong>The owner and member flow.</strong> Email-code sign-in, sealing a key, joining, calling, revoking. The contract and API logic is tested offline against fakes; the real SDK calls are not covered.</li>
              <li><strong>A signed usage report.</strong> <code>getOrgUsageReport</code> fails for our tenant with <code>not_org_admin</code>.</li>
              <li><strong>Use by outsiders.</strong> {last
                ? <>The latest snapshot, {last.date}, counts {last.traction.registered} external members and {last.traction.calls_ok} completed calls.</>
                : <>There are no external members, so the <Link href="/traction">traction page</Link> is empty.</>}</li>
            </ul>
          </div>
        </div>
      </section>

      <section aria-labelledby="proof">
        <h2 id="proof" className={s.h2}>Check it yourself</h2>
        <ul className={s.proof}>
          {proof.map((p) => (
            <li key={p.what}>
              <h3>{p.what}</h3>
              <div>
                {p.value && <p className={s.value}>{p.value}</p>}
                <p>{p.note}</p>
                {p.what === "Contract on testnet" && deploy?.wasm_sha256 && <p className={s.hash}>WASM sha256<br />{deploy.wasm_sha256}</p>}
              </div>
              <p className={s.open}>{p.links.map(([label, href]) => <a key={href} href={href}>{label}</a>)}</p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="how" className={s.how}>
        <div>
          <h2 id="how" className={s.h2}>How it works</h2>
          <p>This is the design as coded. The list above says which parts have run.</p>
          <a className="btn ghost" href="/architecture.html">See the architecture</a>
        </div>
        <ol>
          <li><strong>The owner seals the key.</strong> They sign in by email code and paste it once, through an encrypted Terminal 3 session, into the contract.</li>
          <li><strong>Each member gets a seat.</strong> They join by invite and email code, and receive a seat key tied to their own Terminal 3 agent.</li>
          <li><strong>The contract makes the call.</strong> Members point an OpenAI-compatible client at Keypool. The contract checks the caps, calls the provider and returns the reply.</li>
          <li><strong>The owner can revoke one seat.</strong> The shared key stays as it is for everyone else.</li>
        </ol>
      </section>

      <section aria-labelledby="limits" className={s.limits}>
        <h2 id="limits" className={s.h2}>Honest limits</h2>
        <dl>
          <div><dt>You have to trust our tenant account</dt><dd>Members never see the key, but Keypool&apos;s own Terminal 3 tenant account administers the sealed map. It could read or replace the key.</dd></div>
          <div><dt>Caps are soft</dt><dd>Counters settle after each reply, so parallel calls can overshoot. Owners should also set a spend limit at their provider.</dd></div>
          <div><dt>An email is not a person</dt><dd>A code proves control of an inbox. One person can hold several.</dd></div>
          <div><dt>Replies are not streamed</dt><dd>Each arrives whole, or the call times out at Terminal 3&apos;s documented 30-second limit.</dd></div>
          <div><dt>Provider terms still apply</dt><dd>Some providers may not allow a shared key. The owner is responsible for checking.</dd></div>
        </dl>
      </section>

      <section aria-labelledby="more">
        <h2 id="more" className={s.h2}>Read more</h2>
        <ul className={s.links}>
          <li><a href={REPO}>github.com/edycutjong/keypool</a><span>The code, contract and evidence files.</span></li>
          <li><Link href="/traction">Traction page</Link><span>{last ? "Counts from the committed usage snapshots." : "Empty until real members join."}</span></li>
          <li><a href={`${FILE}/docs/DX-REPORT.md`}>Notes for the Terminal 3 team</a><span>What we hit while building on the SDK.</span></li>
          <li><a href="https://dev.to/edycutjong/my-api-was-down-for-four-days-and-the-status-page-said-it-was-fine-32pp">My API was down for four days and the status page said it was fine</a><span>The write-up on dev.to.</span></li>
        </ul>
      </section>
    </div>
  );
}
