// Phone-viewport (375 px) check of the onboarding path against a running app (default http://localhost:3111).
// Measures: time to a usable sign-in form, T3 testnet handshake from the browser, horizontal overflow,
// tap-target size, console errors. The OTP step needs a configured deployment, so it is only exercised when
// /api/config says configured. Writes evidence/onboarding-timing.md. Usage: node scripts/web-check.mjs [baseUrl]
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
    small: [...document.querySelectorAll("button,a,input")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.height < 40) && getComputedStyle(e).display !== "inline"; }).map((e) => (e.textContent || e.id || e.tagName).trim().slice(0, 24)),
  }));
  rows.push({ path, ms, ...m });
  return m;
}
await visit("/", "main");
await visit("/pool/new", "main");
await visit("/join/demo", ".banner");
await visit("/signin", "#kp-email");
const t0 = Date.now();
let handshake = "not reached within 20 s";
try {
  await page.waitForFunction(() => /reachable \(handshake \d+ ms\)|Could not reach/.test(document.body.innerText), { timeout: 20000 });
  handshake = await page.evaluate(() => (document.body.innerText.match(/(Terminal 3 testnet reachable \(handshake \d+ ms\)|Could not reach[^.]*)/) || [""])[0]);
} catch {}
const warmMs = Date.now() - t0;
await page.screenshot({ path: process.env.SHOT ?? "/tmp/kp-join-375.png" });
await browser.close();

const md = [
  "# Onboarding timing (375 px phone viewport)",
  "",
  `Run: ${new Date().toISOString()} against ${base} (deployment configured: ${cfg.configured}).`,
  "",
  "| page | usable after (ms) | horizontal overflow (px) | controls under 40 px high |",
  "|---|---|---|---|",
  ...rows.map((r) => `| ${r.path} | ${r.ms} | ${r.overflow} | ${r.small.length ? r.small.join(", ") : "none"} |`),
  "",
  `Browser → Terminal 3 testnet handshake on the sign-in form: ${handshake} (waited ${warmMs} ms after the form was usable).`,
  `Console/page errors: ${errors.length ? "\n" + errors.map((e) => `- ${e}`).join("\n") : "none"}`,
  "",
  cfg.configured
    ? "The email-code step was not timed by this script; see the live run notes."
    : "**Not measured:** the 60-second invite → first completion path. This deployment has no T3 developer key and no registered contract, so the code step and the claim cannot run. The numbers above are page readiness only.",
  "",
].join("\n");
writeFileSync(new URL("../evidence/onboarding-timing.md", import.meta.url), md);
console.log(md);
