# Security policy

Keypool is an early testnet build. Report vulnerabilities privately through GitHub's "Report a vulnerability" on this repository (Security tab); please do not open a public issue.

## Key-handling policy

- The upstream provider key is pasted by the owner in their own encrypted T3 session straight into a contract-only map. No Keypool API route accepts it; the web server never receives it.
- No function of the contract returns the key (an export-list test enforces this). Upstream replies are decoded and scrubbed of the key, and error replies carry no provider text.
- Seat keys pass through the API as the Bearer of each call. The server code never logs or stores them; only an in-memory hash is kept.
- Revocation: `deleteAgent` plus a `kp-revoked` marker the contract checks on every call.
- Credentials (T3 developer key, provider keys) live in `~/.config/`, never in the tree. CI runs gitleaks on every push.
- Trust boundary: Keypool's own T3 tenant account administers the contract-only map and can register new contract versions, so it could read or replace the key. Contract versions and hashes are listed in `contract/` docs as they are published.
