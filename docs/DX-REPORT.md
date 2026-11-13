# T3 developer-experience log (Keypool)

What we hit while building on the T3 ADK, newest first. Written for the T3 team as much as for us.

| Date | Area | What happened | What we did |
|---|---|---|---|
| 2026-11-13 | SDK versions | The docs reference names 5.32.0 as current; npm had 5.40.0 the same day (published 2026-11-13). The SDK's minor version can break (`patch=fix, minor=break-or-feature`). | Pinned `@terminal3/t3n-sdk` 5.32.0 exactly (with `@terminal3/t3n-client` 0.2.1, its resolved dependency). A testnet handshake on 5.32.0 works (`evidence/spike-handshake.json`). We move to a newer version only after re-running the spike on it. |
| 2026-11-13 | Quotas | `TenantClient.setDefaultQuotas` / `updateQuotas` in 5.32.0 take an `AdminActionAuth` (`signAdminBody` → `POST /api/admin`) and set **tenant** quotas (operator-config row). They are not per-agent quotas a tenant can set for its own org's agents. | Keypool's caps are enforced only by the contract's own KV counters (per seat per day, per pool per month). We do not claim T3 quotas cap anything. |
| 2026-11-13 | WIT | The npm packages ship no `.wit` files, and the docs show the plain `http` interface only through a usage example (`http_iface::call(&Request{..})`). | `contract/wit/deps/host-interfaces-2.1.0/package.wit` reproduces `http` from that example and from the `http-with-placeholders` records. It is re-checked against testnet when the contract is registered. |
| 2026-11-13 | Time | "Capabilities come from your WIT imports" lists only `tenant-base` (kv-store, logging, tenant-context) and `tenant-http` (+ http) for tenant contracts; `time/clock` is listed with "verify current maturity". | No `clock` import. Day/month buckets use `tenant-context.cluster-timestamp-secs`. |
| 2026-11-13 | Timeouts | `invoke()` defaults to a 30 s fetch timeout, the same as the contract `http` egress cap (30 s, changelog). A slow upstream reply can time out the caller before the contract returns. | The proxy will pass `timeoutMs` > 30 s to `invoke`. |
| 2026-11-13 | Build | `cargo build --target wasm32-wasip2` (the documented build) links the std WASI imports (`wasi:cli/*`, `wasi:io/*`, `wasi:clocks/monotonic-clock`) next to the host interfaces. | Kept as documented; checked at registration. |
