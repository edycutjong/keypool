# Onboarding timing (375 px phone viewport)

Run: 2026-11-13T20:17:27.627Z against http://localhost:3111 (deployment configured: false).

| page | usable after (ms) | horizontal overflow (px) | controls under 40 px high |
|---|---|---|---|
| / | 59 | 0 | none |
| /pool/new | 25 | 0 | none |
| /join/demo | 162 | 0 | none |
| /signin | 134 | 0 | none |

Browser → Terminal 3 testnet: same-origin relay: trust-manifest 200, status 200 (108 ms); the SDK handshake itself runs on the sign-in form of a configured deployment (108 ms).
Console/page errors: none

**Not measured:** the 60-second invite → first completion path, the OTP cells, the owner form and the terms checkbox. This deployment has no T3 developer key and no registered contract, so those screens are hidden behind a "Not live yet" notice and cannot render. The numbers above are page readiness of the screens that do render; re-run against a configured deployment (the threshold to meet there is 44 px).
