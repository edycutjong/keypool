# Contributing to Keypool

1. Branch from `main` and run `npm install`.
2. Run what you touched: `npm run typecheck`, `npm test`, and `npm run web:build && npm run e2e` for the web app.
3. Use conventional commit titles. They set the next version: `feat:` minor, `fix:` or `perf:` patch, `!` major.
4. Open a pull request. CI must pass.

Changes under `contract/` need care: the contract registered on testnet has a recorded WASM hash (`evidence/spike-deploy.json`), so they ship only with a new contract version.

Never put a provider key, seat key or T3 key in an issue, a test or a commit. Report security problems as described in [SECURITY.md](../SECURITY.md).
