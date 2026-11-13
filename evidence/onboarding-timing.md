# Onboarding timing (375 px phone viewport)

Run: 2026-11-13T20:10:25.345Z against https://keypool.vercel.app (deployment configured: false).

| page | usable after (ms) | horizontal overflow (px) | controls under 40 px high |
|---|---|---|---|
| / | 1475 | 0 | none |
| /pool/new | 592 | 0 | none |
| /join/demo | 1440 | 0 | none |
| /signin | 544 | 0 | none |

Browser → Terminal 3 testnet handshake on the sign-in form: Terminal 3 testnet reachable (handshake 3935 ms) (waited 4973 ms after the form was usable).
Console/page errors: none

**Not measured:** the 60-second invite → first completion path. This deployment has no T3 developer key and no registered contract, so the code step and the claim cannot run. The numbers above are page readiness only.
