# Security policy

Keypool is an early testnet build. Report vulnerabilities privately through GitHub's "Report a vulnerability" on this repository (Security tab); please do not open a public issue.

## Key-handling policy

- The upstream provider key is pasted by the owner in their own encrypted T3 session straight into a contract-only map. No Keypool API route accepts it; our web server only relays that session as ciphertext.
- No contract function returns the key (an export-list test pins the exported functions). Upstream replies are decoded and scrubbed of the key, and error replies return a fixed message plus the provider's `type` / `code` only when they are short identifiers sharing no 8-byte fragment with the key, never provider message text.
- Seat keys pass through the API as the Bearer of each call. The server code never logs or stores them; its caches hold only a SHA-256 of it; the raw key lives in memory for the life of the request.
- Revocation: `deleteAgent` plus a `kp-revoked` marker the contract checks on every `chat` call.
- Credentials (T3 developer key, provider keys) live in `~/.config/`, never in the tree. CI runs gitleaks on every push to `main` and every pull request.
- Trust boundary: Keypool's own T3 tenant account administers the contract-only map and can register new contract versions, so it could read or replace the key.
