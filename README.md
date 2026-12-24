<div align="center">

# 🔑 Keypool

**Share one LLM API key with your team or class. Each person signs in with their email, gets their own T3 agent and a capped allowance. Members never see the key; it is never sent to our web server in the clear.**

[Live app (T3 testnet)](https://keypool.edycu.dev) · [Demo video (2:50)](https://youtu.be/qk-81MxXc9A) · [Traction dashboard](https://keypool.edycu.dev/traction) · [Judge page](https://keypool.edycu.dev/judge) · [DEMO.md](DEMO.md) · [Friction log](docs/DX-REPORT.md)

[![CI/CD](https://github.com/edycutjong/keypool/actions/workflows/ci.yml/badge.svg)](https://github.com/edycutjong/keypool/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/edycutjong/keypool)](https://github.com/edycutjong/keypool/releases) ![T3 testnet](https://img.shields.io/badge/Terminal%203-testnet-blue) ![Rust WASM contract](https://img.shields.io/badge/contract-Rust%20%E2%86%92%20WASM-orange) ![Next.js](https://img.shields.io/badge/web-Next.js-black) ![License MIT](https://img.shields.io/badge/license-MIT-green) ![tests 134](https://img.shields.io/badge/tests-134%20passing-brightgreen)

</div>

> **Status: early build on T3 Network testnet. Not production.** The key is sealed in a T3 contract that has no function returning it (an export-list test pins the exported functions; separate tests cover scrubbing). The contract is registered on testnet (v1.0.2, contract id 1326, 2026-12-19: [`evidence/spike-deploy.json`](evidence/spike-deploy.json)) and the app at keypool.edycu.dev is connected to it. **The owner and member flow (seal a key, join, call, revoke) has not run on testnet yet, and there are no members.** Live evidence so far: the contract deploy and `init`, an admin session ([`evidence/spike-admin.json`](evidence/spike-admin.json)), the deployed API reading the contract's empty seat list (`/api/report`), and two handshakes: one direct ([`evidence/spike-handshake.json`](evidence/spike-handshake.json)) and one through the deployed same-origin relay, 3045 ms from Node ([`evidence/relay-handshake.json`](evidence/relay-handshake.json)). The traction dashboard is empty until real members join; nothing on it is simulated.

## 🧭 How it works

1. The owner signs in by email code (no wallet) and pastes the upstream key once, in their own encrypted T3 session, straight into the contract.
2. The owner shares an invite link. Each member signs in by email code and gets their own T3 agent with a capped allowance.
3. Members point any OpenAI-compatible client at `<app>/p/<pool>/v1` with their seat key as the Bearer. The contract checks the caps, calls the upstream from inside T3 and returns the reply.
4. The owner sees per-seat usage beside T3's signed usage report, and can revoke a member (`deleteAgent`) without changing the key.

Architecture diagram and reproduce steps: [DEMO.md](DEMO.md).

## 🧩 T3 methods used

| T3 capability | Where it is used |
|---|---|
| `resolveTrustAnchor`, `handshake`, `authenticate` (email OTP) | sessions for owners and members (`t3/`, `web/`); the handshake ran on testnet |
| `createAgent`, `updateAgent` (owner DID) | one T3 agent per member at join |
| `updateMemberDelegation`, `addDelegationGrants` | per-seat grants for `chat` and `seat-status`; the member-edge `chat` grant carries `allowed_hosts` limited to the pool's one upstream host (`seat-status` is read-only and carries none) |
| `tenant.maps.create`, `tenant.contracts.register` | contract-only map for the sealed key, contract deploy (`scripts/spike.ts deploy`) |
| `invoke` (seat key), `executeAndDecode` (admin) | `invoke` for every proxied `chat` / `seat-status` call; `executeAndDecode` for lifecycle actions |
| WIT `http`, `kv-store`, `tenant-context` (inside the contract) | upstream egress, caps and counters, caller identity and time |
| `fundAgent` | owner top-ups (and optional follow-up credits at join, off by default; a new seat's credits come from `createAgent` `initialCredits`) |
| `deleteAgent` | revoke and re-issue |
| `getActivityLog` | per-seat usage |
| `getOrgUsageReport`, `getOrgActivityCountForWindow` | signed usage report behind `/traction` |

These are call sites in the code. Run on testnet so far: `resolveTrustAnchor`, `handshake`, `authenticate` (the admin key, not yet email codes), `tenant.maps.create`, `tenant.contracts.register` and `executeAndDecode` (`seat-export`). `getOrgUsageReport` currently fails for our tenant with `not_org_admin`. The rest has not run on testnet yet.

## 🧱 What exists today

| Part | Where | State today |
|---|---|---|
| TEE contract (Rust → WASM component) | [`contract/`](contract/) | pools, sealed key, invites, org-credit bounds (pools per owner, seats per pool, a global seat budget reserved at join start, per-pool and global top-up ledgers), sign-in tickets, the join state machine (claim → mint → bind → deliver, crash restart, one lost-response re-mint), revoke / re-issue, kill switch, caps, per-seat daily caps, pool monthly cap, OpenAI-compatible egress (text-only, non-streaming; messages rebuilt to role / content / name and text parts only; JSON replies decoded, then every string and object key scrubbed of the exact key; error replies (non-2xx) return no provider text, only a fixed message and short type / code identifiers). Tested natively against an in-memory host (66 tests); registered on testnet as v1.0.2 (id 1326), where `init` and `seat-export` have run. |
| T3 layer (`@terminal3/t3n-sdk` 5.32.0) | [`t3/`](t3/) | trust-anchored sessions, email-OTP sign-in, seat grants, seat lifecycle, usage evidence, and an offline check of T3's signed usage report (payload hash + signer; tested on synthetic fixtures only, no real T3 report seen yet). 12 unit tests; the seat-lifecycle calls in `admin.ts` have no unit test (they are testnet round trips). On testnet, only the admin session has run. |
| API (framework-free, Web `Request`/`Response`) | [`server/`](server/) | OpenAI-compatible proxy (`<app>/p/<pool>/v1`, seat key as the Bearer), ticket sign-in sessions, `/api/join`, owner actions (invite, revoke, re-issue, kill, caps, top-up), `/api/report` (cached, concurrent misses shared, at most 6 uncached T3 report fetches a minute per instance). 49 unit tests against fakes of the two T3 ports. `server/src/t3ports.ts` wires the real SDK; no test touches it; on testnet it has opened the admin session and read the seat list, nothing more (`usage-snapshot.ts` and `refill.ts` also use it). |
| Testnet spike + ops scripts | [`scripts/`](scripts/) | `spike.ts`: `handshake`, `admin` and `deploy` have run on testnet; `seat`, `pool`, `latency`, `usage` and `flow` (the whole core flow through the real API router) have not (`seat`, `pool` and `flow` need email inboxes for the one-time codes). `usage-snapshot.ts` (daily signed evidence) was tried and fails with `not_org_admin`; `refill.ts` has not run. |
| Friction log for the T3 team | [`docs/DX-REPORT.md`](docs/DX-REPORT.md) | |


How the key is meant to travel: the pool owner pastes it in their own encrypted T3 session, straight
into the contract; Keypool's API never receives it (no API route accepts it). Members' seat keys are minted
by Keypool's API at join (returned once in the `/api/join` response) and pass through it as the Bearer of
each proxied call. The API code (`server/`) never logs or stores them; the proxy keeps only a hash of the key in memory. The
spike script keeps its own test seat's key in `~/.config/t3/keypool-spike.json` (mode 0600, outside the repo).
Chat completions are non-streaming: a `stream: true` request gets the finished reply as one SSE chunk,
flagged `x-keypool-streaming: emulated`. The tenant account that registers the contract is
trusted; reads of the contract's maps from outside the contract have not been tested yet.

## ⚠️ Honest limits

- **Testnet, test credits.** Every page says "testnet".
- **Verified email, not unique human.** An email code proves control of an inbox only.
- **Non-streaming.** A reply is returned whole, or the call times out at T3's 30 s egress bound (per T3's changelog; not yet observed on testnet); `stream: true` gets the finished reply as one SSE chunk, flagged `x-keypool-streaming: emulated`.
- **Caps are soft under parallel calls.** Counters settle after the reply. T3 quotas do not cap upstream spend, and the per-agent quota API in SDK 5.32.0 is operator-only (see [DX-REPORT](docs/DX-REPORT.md)), so the contract's KV counters are the only caps. Owners should also set a spend limit at their provider.
- **Who can read the key.** Members never see it, and Keypool's web server never receives it in the clear (the owner's encrypted session passes through our same-origin relay as ciphertext). Keypool's own T3 tenant account administers the contract-only map, so it could read or replace the entry; owners trust Keypool's published contract, its tenant account and T3's enclave. Reads of the map from outside the contract have not been tested yet.
- **Seat keys pass through our proxy** as the Bearer of each call. They never include the upstream key; a leaked seat key reaches only that member's capped, revocable seat.
- **Upstream terms.** Sharing a key may break a provider's terms. The owner is responsible and must tick a checkbox saying so at pool creation.

## 🧪 Tests and CI

134 unit tests: contract 66 (native, in-memory host), T3 layer 12, server 49, web 7. Another 12 browser checks run at desktop and phone size against a build with no credentials, so they cover pages and refusals, not the live T3 flow. Key-handling policy: [SECURITY.md](SECURITY.md).

Every push to `main` runs six stages ([`ci.yml`](.github/workflows/ci.yml)):

1. **Quality:** typecheck and all four unit suites.
2. **Security:** gitleaks over the full history, plus `npm audit` (advisory; it reports open findings and does not block).
3. **Build:** the web app and the WASM contract.
4. **Browser tests:** Playwright.
5. **Lighthouse:** accessibility under 90 fails; the other scores only warn.
6. **Deployment check:** waits for Vercel to deploy the commit, then checks the live site.

When all six pass, [`release.yml`](.github/workflows/release.yml) publishes a semantic version from the commit messages: `feat:` is a minor version, `fix:` or `perf:` a patch, and `!` or `BREAKING CHANGE:` a major. These versions cover the repo; the T3 contract has its own (v1.0.2). Dependabot watches npm and Actions.

## 🚀 Run it

```bash
npm install
npm test                 # vitest (t3/, server/, web/) + cargo test (contract/)
npm run contract:build   # WASM component
npm run spike -- handshake
```

License: MIT.
