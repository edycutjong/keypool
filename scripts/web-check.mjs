// Phone-viewport (375 px) check of the onboarding path against a running app (default http://localhost:3111).
// Measures: time to a usable page, horizontal overflow, controls under 44 px high, console errors, and the
// browser → Terminal 3 testnet path. On a configured deployment the sign-in form shows the SDK handshake time;
// on an unconfigured one (form hidden) it probes the same-origin /t3 relay instead. The email-code step and
// everything after it are NOT exercised here. Writes evidence/onboarding-timing.md.
// Usage: node scripts/web-check.mjs [baseUrl]
import puppeteer from "puppeteer-core";
import { writeFileSync } from "node:fs";

const base = (process.argv[2] ?? "http://localhost:3111").replace(/\/+$/, "");
const chrome = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 375, height: 812, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });

const cfg = await (await fetch(`${base}/api/config`)).json();
const rows = [];
async function visit(path, readySel) {
  const t0 = Date.now();
  await page.goto(base + path, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(readySel, { timeout: 15000 });
  const ms = Date.now() - t0;
  const m = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    small: [...document.querySelectorAll("button,a,input")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height < 44 && getComputedStyle(e).display !== "inline"; }).map((e) => (e.textContent || e.id || e.tagName).trim().slice(0, 24)),
  }));
  rows.push({ path, ms, ...m });
}
await visit("/", "main");
await visit("/pool/new", "main");
await visit("/join/demo", ".banner, #kp-email");
await visit("/signin", cfg.configured ? "#kp-email" : ".banner");

const t0 = Date.now();
let handshake = "not reached within 20 s";
if (cfg.configured) {
  try {
    await page.waitForFunction(() => /reachable \(handshake \d+ ms\)|Could not reach/.test(document.body.innerText), { timeout: 20000 });
    handshake = await page.evaluate(() => (document.body.innerText.match(/(Terminal 3 testnet reachable \(handshake \d+ ms\)|Could not reach[^.]*)/) || [""])[0]);
  } catch { /* keep the default text */ }
} else {
  handshake = await page.evaluate(async () => {
    const t = performance.now();
    const m = await fetch("/t3/api/trust-manifest");
    const st = await fetch("/t3/status");
    return `two GETs through the same-origin relay (no POST, no browser handshake): trust-manifest ${m.status}, status ${st.status} (${Math.round(performance.now() - t)} ms); the SDK handshake itself runs on the sign-in form of a configured deployment`;
  });
}
const waitMs = Date.now() - t0;
await page.screenshot({ path: process.env.SHOT ?? "/tmp/kp-join-375.png" });
await browser.close();

const md = [
  "# Onboarding timing (emulated 375 px viewport: desktop Chrome, unthrottled, one run)",
  "",
  `Run: ${new Date().toISOString()} against ${base} (deployment configured: ${cfg.configured}).`,
  "",
  "| page | usable after (ms) | horizontal overflow (px) | controls under 44 px high |",
  "|---|---|---|---|",
  ...rows.map((r) => `| ${r.path} | ${r.ms} | ${r.overflow} | ${r.small.length ? r.small.join(", ") : "none"} |`),
  "",
  `Browser → Terminal 3 testnet: ${handshake}.`,
  `Console/page errors: ${errors.length ? "\n" + errors.map((e) => `- ${e}`).join("\n") : "none"}`,
  "",
  cfg.configured
    ? "The email-code step and the claim were not timed by this script."
    : "**Not measured:** the 60-second invite → first completion path, the OTP cells, the owner form and the terms checkbox. This deployment has no T3 developer key and no registered contract, so those screens are hidden behind a \"Not live yet\" notice and cannot render. The numbers above are page readiness of the screens that do render; re-run against a configured deployment (tap-target threshold used here: 44 px).",
  "",
].join("\n");
writeFileSync(new URL("../evidence/onboarding-timing.md", import.meta.url), md);
console.log(md);
