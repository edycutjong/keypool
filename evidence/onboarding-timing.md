# Onboarding timing (375 px phone viewport)

Run: 2026-11-13T20:08:26.139Z against https://keypool.vercel.app (deployment configured: false).

| page | usable after (ms) | horizontal overflow (px) | controls under 40 px high |
|---|---|---|---|
| / | 400 | 0 | none |
| /pool/new | 551 | 0 | none |
| /join/demo | 1651 | 0 | none |
| /signin | 47 | 0 | none |

Browser → Terminal 3 testnet handshake on the sign-in form: Terminal 3 testnet reachable (handshake 3928 ms) (waited 5124 ms after the form was usable).
Console/page errors: 
- Failed to load resource: the server responded with a status of 404 ()

**Not measured:** the 60-second invite → first completion path. This deployment has no T3 developer key and no registered contract, so the code step and the claim cannot run. The numbers above are page readiness only.
