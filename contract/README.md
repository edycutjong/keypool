# keypool contract

Rust → WASM component (`wasm32-wasip2`) for the T3 Network TEE, testnet.

- **Host imports**: `tenant-context`, `logging`, `kv-store`, `http`, the imports that select T3's
  `tenant-http` world. The `wasm32-wasip2` build also pulls in the standard WASI imports
  (`wasi:cli/*`, `wasi:io/*`, `wasi:clocks/monotonic-clock`; see `docs/DX-REPORT.md`). No `clock` host
  import: day/month buckets come from `tenant-context.cluster-timestamp-secs`. Registered on testnet as v1.0.2 (`evidence/spike-deploy.json`).
- **Exports**: `init`, `create-pool`, `seal-key`, `pool-status`, `chat`, `open-invite`, `claim-seat`,
  `owner-ticket`, `member-ticket`, `redeem-ticket`, `begin-join`, `record-agent`, `bind-seat`,
  `confirm-delivery`, `revoke-seat`, `reissue-seat`, `kill-pool`, `unkill-pool`, `set-caps`, `seat-status`,
  `seat-export`, `note-topup`. No function returns the sealed key; `src/tests.rs` fails if the export list changes.
- **Maps** (`private`, readers = writers = this contract, created by `scripts/spike.ts deploy`, which has
  run on testnet): `kp-config`, `kp-keys`, `kp-pools`, `kp-seats`, `kp-invites` (keyed by sha256 of the invite code),
  `kp-tickets` (sha256 of the browser's nonce → host-stamped DID, 5 min), `kp-enroll`, `kp-index` (pool ids;
  Keypool does not import the host KV `scan`; also per-owner pool lists, the global minted-seat count and
  the global top-up total), `kp-revoked` (revocation markers, written only by revoke / re-issue / the
  lost-response re-mint, enforced by `chat`, `begin-join`, `bind-seat` and `note-topup` and shown in the
  `pool-status` / `seat-status` views; the hot path never
  writes them, so a stale whole-document write cannot undo a revoke).
- **Request policy**: only text chat-completions; forwarded fields are an allowlist (`model`, `messages`,
  `temperature`, `top_p`, `stop`, `max_tokens`, `stream`, `presence_penalty`, `frequency_penalty`,
  `seed`); `tools`, `tool_choice`, `functions`, `function_call` and `response_format` are refused with a
  400; `max_tokens` is clamped to the pool's limit and `stream` forced off. The upstream host must be a
  lowercase DNS name with no IP-like labels and not on a short denylist of wildcard-DNS services (nip.io,
  sslip.io, xip.io, localtest.me, lvh.me, traefik.me); T3's egress policy is expected to refuse private,
  loopback and metadata hosts as a second line (not yet confirmed on testnet).
- **Allowances**: a call charges one request and its full reserve (body bytes + clamped `max_tokens`)
  before egress, then trues up to the provider's `usage.total_tokens`. Caps are soft under concurrency.
- **Caller checks**: `init` only by the tenant; `seal-key` only when the caller DID is the pool owner (the admin is refused);
  `pool-status` and every owner action by the owner, or by the admin acting for the owner (`acting_did`);
  the join functions and `redeem-ticket` / `seat-export` by the admin only; `claim-seat` / `owner-ticket` /
  `member-ticket` record the host-stamped caller, never a DID from the input. `chat` accepts either the seat
  agent or its member as the caller (which one the host stamps on a delegated `invoke` is still open).

Every function is written against the `Host` trait (`src/host.rs`), so the whole state machine runs in
native tests against an in-memory host:

```bash
cargo test                                         # native unit + state-machine tests
cargo build --release --target wasm32-wasip2       # → target/wasm32-wasip2/release/keypool_contract.wasm
```

Provenance: the wit-bindgen skeleton and `generic-input` shape are adapted from the author's own
[visor](https://github.com/edycutjong/visor) contract (MIT). The Keypool logic is new.
