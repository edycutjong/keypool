# Keypool demo and reproduce steps

Everything here is built for T3 **testnet** with test credits. Status today: the contract is registered on testnet and the app is connected to it. Of the stages marked *needs key*, only `admin` and `deploy` have run; the owner and member flow has not. No numbers are published here because none have been measured yet (latency and usage evidence land in `evidence/` when the live stages run).

## Architecture

```mermaid
flowchart LR
  O[Owner browser<br/>email OTP session] -->|key pasted in encrypted T3 session| C
  M[Member client<br/>OpenAI-compatible, seat key as Bearer] -->|POST /p/pool/v1/chat/completions| P[Keypool API on Vercel<br/>server/ + web/]
  P -->|invoke chat, seat key| C[(Keypool contract in T3 TEE<br/>Rust to WASM)]
  C -->|KV: caps, counters, kp-revoked| C
  C -->|WIT http, non-streaming, the pool's one upstream host| U[Upstream LLM provider]
  P -->|createAgent, fundAgent, deleteAgent,<br/>grants, activity log| T[T3 tenant APIs]
  T -->|signed getOrgUsageReport| D[/traction dashboard/]
```

The upstream key is designed to live only in the contract-only map. No API route accepts it; the API sees each seat key and forwards it to T3. Keypool's own tenant account administers that map, so it could read or replace the key. Full diagram: https://keypool.edycu.dev/architecture.html

## Reproduce

| Step | Command | Needs key |
|---|---|---|
| Install and unit tests (134) | `npm install && npm test` | no |
| Build the WASM contract | `npm run contract:build` | no |
| Testnet handshake (evidence: `evidence/spike-handshake.json`) | `npm run spike -- handshake` | no |
| Testnet handshake through the deployed relay (evidence: `evidence/relay-handshake.json`) | `npx tsx scripts/relay-handshake.ts https://keypool.vercel.app/t3` | no |
| Admin check, deploy contract and maps | `npm run spike -- admin` then `npm run spike -- deploy` | yes (`~/.config/t3/keypool.env`) |
| Create a pool | `npm run spike -- pool <owner inbox>` | yes + inbox |
| Whole core flow: seal, invite, member call, revoke | `npm run spike -- flow <owner inbox> <member inbox> --keep` | yes + 2 inboxes |
| Proxy latency | `npm run spike -- latency 20` | yes |
| Signed usage report | `npm run spike -- usage` | yes |
| Daily signed evidence snapshot | `npm run usage-snapshot` | yes |

Credentials stay in `~/.config/`, never in the tree. Then set the Vercel env vars and check `https://keypool.edycu.dev/api/config` returns `configured:true`.

## Demo path (≈3 min once live)

1. Owner signs in with an email code and creates a pool; pastes the key once.
2. Owner copies the invite link; a member signs in by email code in a second window and receives a seat key.
3. Member runs `curl <app>/p/<pool>/v1/chat/completions` and gets a reply.
4. Owner opens the dashboard: per-seat usage beside T3's signed report.
5. Owner revokes the member; the same curl now fails, and the key is unchanged.
