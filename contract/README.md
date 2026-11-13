# keypool contract

Rust → WASM component (`wasm32-wasip2`) for the T3 Network TEE, testnet.

- **Imports** (its whole capability set): `tenant-context`, `logging`, `kv-store`, `http`. Linked
  against T3's `tenant-http` world. No `clock` import: day/month buckets come from
  `tenant-context.cluster-timestamp-secs`.
- **Exports**: `init`, `create-pool`, `seal-key`, `pool-status`, `chat`. No function returns the
  sealed key; `src/tests.rs` fails if the export list changes.
- **Maps** (`private`, readers = writers = this contract): `kp-config`, `kp-keys`, `kp-pools`, `kp-seats`.

Every function is written against the `Host` trait (`src/host.rs`), so the whole state machine runs in
native tests against an in-memory host:

```bash
cargo test                                         # native unit + state-machine tests
cargo build --release --target wasm32-wasip2       # → target/wasm32-wasip2/release/keypool_contract.wasm
```

Provenance: the wit-bindgen skeleton and `generic-input` shape are adapted from the author's own
[visor](https://github.com/edycutjong/visor) contract (MIT). The Keypool logic is new.
