# Keypool

Share one LLM API key with your team or class. Keypool is designed so each person signs in with their email
and gets their own T3 agent and a capped allowance (the member flow is not built yet). Members never see the
key: it is sealed inside a T3 contract that has no function returning it (an export-list test enforces that;
the contract is not on testnet yet).

**Status: early build on T3 Network testnet. Not production.** What exists today is listed below. The live
evidence so far is one testnet handshake ([`evidence/spike-handshake.json`](evidence/spike-handshake.json)).
The member flow is still being built.

| Part | Where | State today |
|---|---|---|
| TEE contract (Rust → WASM component) | [`contract/`](contract/) | pools, sealed key, per-seat daily caps, pool monthly cap, OpenAI-compatible egress (text-only, non-streaming). Tested natively against an in-memory host (27 tests); not yet registered on testnet. Seat enrollment (adding a member to a pool) is the next piece. |
| T3 layer (`@terminal3/t3n-sdk` 5.32.0) | [`t3/`](t3/) | trust-anchored sessions, email-OTP sign-in, seat grants, seat lifecycle and usage-evidence code. 9 unit tests (sessions with a stubbed SDK, grants, error mapping, evidence redaction); the seat-lifecycle calls in `admin.ts` have no unit test yet. Not yet run on testnet. |
| Testnet spike | [`scripts/spike.ts`](scripts/spike.ts) | `handshake` stage run on testnet; the other stages need the T3 developer key (or state from the stages that use it) |
| Friction log for the T3 team | [`docs/DX-REPORT.md`](docs/DX-REPORT.md) | |

How the key is meant to travel: the pool owner pastes it in their own encrypted T3 session, straight
into the contract. Keypool is designed not to store it (no Keypool server exists yet). The tenant account that registers the contract is
trusted; reads of the contract's maps from outside the contract have not been tested yet.

```bash
npm install
npm test                 # vitest (t3/) + cargo test (contract/)
npm run contract:build   # WASM component
npm run spike -- handshake
```

License: MIT.
