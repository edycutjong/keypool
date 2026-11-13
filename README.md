# Keypool

Share one LLM API key with your team or class. Keypool is designed so each person signs in with their email
and gets their own T3 agent and a capped allowance. Members never see the key: it is sealed inside a T3
contract that has no function returning it (an export-list test enforces that; the contract is not on
testnet yet).

**Status: early build on T3 Network testnet. Not production.** What exists today is listed below. The live
evidence so far is one testnet handshake ([`evidence/spike-handshake.json`](evidence/spike-handshake.json)).
The member flow is written and tested offline; it has not run on testnet yet. A Next.js app (`web/`) is deployed at https://keypool.vercel.app but switched off for sign-in until a Terminal 3 developer key is configured.

| Part | Where | State today |
|---|---|---|
| TEE contract (Rust → WASM component) | [`contract/`](contract/) | pools, sealed key, invites, org-credit bounds (pools per owner, seats per pool, a global seat budget reserved at join start, per-pool and global top-up ledgers), sign-in tickets, the join state machine (claim → mint → bind → deliver, crash restart, one lost-response re-mint), revoke / re-issue, kill switch, caps, per-seat daily caps, pool monthly cap, OpenAI-compatible egress (text-only, non-streaming; messages rebuilt to role / content / name and text parts only; JSON replies decoded, then every string and object key scrubbed of the exact key; error replies (non-2xx) return no provider text, only a fixed message and short type / code identifiers). Tested natively against an in-memory host (66 tests); not yet registered on testnet. |
| T3 layer (`@terminal3/t3n-sdk` 5.32.0) | [`t3/`](t3/) | trust-anchored sessions, email-OTP sign-in, seat grants, seat lifecycle, usage evidence, and an offline check of T3's signed usage report (payload hash + signer; tested on synthetic fixtures only, no real T3 report seen yet). 12 unit tests; the seat-lifecycle calls in `admin.ts` have no unit test (they are testnet round trips). Not yet run on testnet. |
| API (framework-free, Web `Request`/`Response`) | [`server/`](server/) | OpenAI-compatible proxy (`<app>/p/<pool>/v1`, seat key as the Bearer), ticket sign-in sessions, `/api/join`, owner actions (invite, revoke, re-issue, kill, caps, top-up), `/api/report` (cached, concurrent misses shared, at most 6 uncached T3 report fetches a minute per instance). 49 unit tests against fakes of the two T3 ports. `server/src/t3ports.ts` wires the real SDK; no test touches it and it has not run on testnet yet (its first run will be the spike's `flow` stage; `usage-snapshot.ts` and `refill.ts` also use it). |
| Testnet spike + ops scripts | [`scripts/`](scripts/) | `spike.ts`: `handshake` run on testnet; `admin`, `deploy`, `seat`, `pool`, `latency`, `usage` and `flow` (the whole core flow through the real API router) need the T3 developer key (`seat`, `pool` and `flow` also need team email inboxes for the one-time codes). `usage-snapshot.ts` (daily signed evidence) and `refill.ts` are not run yet. |
| Friction log for the T3 team | [`docs/DX-REPORT.md`](docs/DX-REPORT.md) | |

How the key is meant to travel: the pool owner pastes it in their own encrypted T3 session, straight
into the contract; Keypool's API never receives it (no API route accepts it). Members' seat keys are minted
by Keypool's API at join (returned once in the `/api/join` response) and pass through it as the Bearer of
each proxied call. The API code (`server/`) never logs or stores them; the proxy keeps only a hash of the key in memory. The
spike script keeps its own test seat's key in `~/.config/t3/keypool-spike.json` (mode 0600, outside the repo).
Chat completions are non-streaming: a `stream: true` request gets the finished reply as one SSE chunk,
flagged `x-keypool-streaming: emulated`. The tenant account that registers the contract is
trusted; reads of the contract's maps from outside the contract have not been tested yet.

```bash
npm install
npm test                 # vitest (t3/, server/) + cargo test (contract/)
npm run contract:build   # WASM component
npm run spike -- handshake
```

License: MIT.
