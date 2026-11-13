"use client";
// The browser side of sign-in. The owner's and the member's own T3 session (email one-time code, no
// wallet) writes a ticket into the contract; our API redeems it and sets a signed cookie. The sealed
// upstream key goes from this browser straight into the contract over the same session.
import { openSession, type Session } from "../../t3/src/session";

export interface Cfg {
  configured: boolean;
  network: string;
  contract?: { name: string; id: string; version: string };
}

export async function loadCfg(): Promise<Cfg> {
  const r = await fetch("/api/config", { cache: "no-store" });
  return (await r.json()) as Cfg;
}

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const newNonce = () => b64u(crypto.getRandomValues(new Uint8Array(24)));
export async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Prefetch while the person types: WASM + verified trust anchor + one real handshake. Resolves with
 * the handshake time in ms; rejects if Terminal 3 testnet is unreachable from this browser.
 */
export async function warm(): Promise<number> {
  const { T3nClient, getNodeUrl, loadWasmComponent, resolveTrustAnchor, setEnvironment, setNodeUrl } = await import("@terminal3/t3n-sdk");
  setEnvironment("testnet");
  setNodeUrl(relayUrl());
  const [wasmComponent, trustAnchor] = await Promise.all([loadWasmComponent(), resolveTrustAnchor("testnet", { baseUrl: relayUrl() })]);
  const t0 = performance.now();
  await new T3nClient({ baseUrl: getNodeUrl(), wasmComponent, trustAnchor }).handshake();
  return Math.round(performance.now() - t0);
}

/** The T3 node refuses browser origins other than terminal3.io, so sessions go through our same-origin relay. */
export const relayUrl = () => `${window.location.origin}/t3`;

export type Otp = { ask: () => Promise<string> };

/** Email-OTP session. `getOtpCode` is awaited by the SDK after T3 emails the code. */
export function signIn(email: string, getOtpCode: () => Promise<string>): Promise<Session> {
  return openSession({ kind: "email", email, getOtpCode }, "testnet", { nodeUrl: relayUrl() });
}

export function contractCall<T>(s: Session, cfg: Cfg, fn: string, input: unknown): Promise<T> {
  if (!cfg.contract) throw new Error("contract not configured");
  return s.client.executeAndDecode<T>({ script_name: cfg.contract.name, script_version: cfg.contract.version, function_name: fn, input });
}

export async function api<T = Record<string, unknown>>(path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const r = await fetch(path, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as T };
}

/** Owner: write a ticket for `pool`, redeem it → cookie. */
export async function ownerSession(s: Session, cfg: Cfg, pool: string) {
  const nonce = newNonce();
  await contractCall(s, cfg, "owner-ticket", { pool, nonce_hash: await sha256hex(nonce) });
  return api("/api/session", { nonce });
}
