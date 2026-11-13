# Keypool

Share one LLM API key with your team or class. Each person signs in with their email, gets their own
T3 agent and a capped allowance. Members never see the key, and it never reaches our server.

**Status: early build on T3 Network testnet.** Not production. Every page and number here is from testnet.

| Part | Where | State |
|---|---|---|
| TEE contract (Rust → WASM component) | [`contract/`](contract/) | sealed key, pools, per-seat day caps, pool month cap, OpenAI-compatible egress; native tests |
| T3 layer (`@terminal3/t3n-sdk` 5.32.0) | [`t3/`](t3/) | trust-anchored sessions, email OTP, seat grants, seat lifecycle, usage evidence |
| Testnet spike | [`scripts/spike.ts`](scripts/spike.ts) | `handshake` stage run on testnet → [`evidence/`](evidence/) |
| Friction log for the T3 team | [`docs/DX-REPORT.md`](docs/DX-REPORT.md) | |

```bash
npm install
npm test                 # vitest (t3/) + cargo test (contract/)
npm run contract:build   # WASM component
npm run spike -- handshake
```

License: MIT.
