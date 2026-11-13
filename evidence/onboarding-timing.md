# Onboarding timing (emulated 375 px viewport: desktop Chrome, unthrottled, one run)

Run: 2026-11-13T20:26:29.343Z against https://keypool.vercel.app (deployment configured: false).

| page | usable after (ms) | horizontal overflow (px) | controls under 44 px high |
|---|---|---|---|
| / | 112 | 0 | none |
| /pool/new | 214 | 0 | none |
| /join/demo | 483 | 0 | none |
| /signin | 175 | 0 | none |

Browser → Terminal 3 testnet: two GETs through the same-origin relay (no POST, no browser handshake): trust-manifest 200, status 200 (1037 ms); the SDK handshake itself runs on the sign-in form of a configured deployment.
Console/page errors: none

**Not measured:** the 60-second invite → first completion path, the OTP cells, the owner form and the terms checkbox. This deployment has no T3 developer key and no registered contract, so those screens are hidden behind a "Not live yet" notice and cannot render. The numbers above are page readiness of the screens that do render; re-run against a configured deployment (tap-target threshold used here: 44 px).
