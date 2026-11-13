# keypool contract

Rust → WASM component (`wasm32-wasip2`) for the T3 Network TEE, testnet.

- **Host imports**: `tenant-context`, `logging`, `kv-store`, `http`, the imports that select T3's
  `tenant-http` world. The `wasm32-wasip2` build also pulls in the standard WASI imports
  (`wasi:cli/*`, `wasi:io/*`, `wasi:clocks/monotonic-clock`; see `docs/DX-REPORT.md`). No `clock` host
  import: day/month buckets come from `tenant-context.cluster-timestamp-secs`. Not yet registered on testnet.
- **Exports**: `init`, `create-pool`, `seal-key`, `pool-status`, `chat`. No function returns the
  sealed key; `src/tests.rs` fails if the export list changes.
- **Maps** (`private`, readers = writers = this contract, created by `scripts/spike.ts deploy`, not yet
  run): `kp-config`, `kp-keys`, `kp-pools`, `kp-seats` are used now; `kp-invites`, `kp-tickets`,
  `kp-enroll` are created for seat enrollment, which is not implemented yet (seats exist only in tests).
- **Request policy**: only text chat-completions; forwarded fields are an allowlist (`model`, `messages`,
  `temperature`, `top_p`, `stop`, `max_tokens`, `stream`, `presence_penalty`, `frequency_penalty`,
  `seed`); `max_tokens` is clamped to the pool's limit and `stream` forced off. The upstream host must be
  a public DNS name (no IP-like labels, no wildcard-DNS services); T3's egress policy, which refuses
  private, loopback and metadata hosts, is the second line.
- **Caller checks**: `init` only by the tenant; `seal-key` only by the pool owner in their own session;
  `pool-status` by the owner, or by the admin acting for the owner.

Every function is written against the `Host` trait (`src/host.rs`), so the whole state machine runs in
native tests against an in-memory host:

```bash
cargo test                                         # native unit + state-machine tests
cargo build --release --target wasm32-wasip2       # → target/wasm32-wasip2/release/keypool_contract.wasm
```

Provenance: the wit-bindgen skeleton and `generic-input` shape are adapted from the author's own
[visor](https://github.com/edycutjong/visor) contract (MIT). The Keypool logic is new.
