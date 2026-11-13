// Opening a T3 session: environment → WASM → verified trust anchor → handshake → authenticate.
// The trust anchor is required since 5.x (the T3nClient constructor throws without it); we never
// pass `{ unsafe_trust_server: true }`.
import {
  T3nClient,
  TenantClient,
  createEmailOtpAuthInput,
  createEthAuthInput,
  eth_get_address,
  getNodeUrl,
  loadWasmComponent,
  metamask_sign,
  resolveTrustAnchor,
  setEnvironment,
  setNodeUrl,
} from "@terminal3/t3n-sdk";

export type T3Env = "testnet";

export type SessionAuth =
  /** Tenant admin / org admin: a secp256k1 key (server-side only, from the environment). */
  | { kind: "eth"; privateKey: string }
  /** Owners and members: email one-time code; `getOtpCode` returns what arrived in the inbox. */
  | { kind: "email"; email: string; getOtpCode: () => Promise<string>; locale?: string };

export interface Session {
  client: T3nClient;
  did: string;
  nodeUrl: string;
  /** Only for the tenant admin session. */
  tenant?: TenantClient;
}

/**
 * `opts.nodeUrl` points the session at a same-origin relay (the browser app: the T3 node's CORS list
 * does not include our origin). The trust anchor is still verified against the SDK-pinned operator
 * key, so a relay that tampered with the manifest would fail the handshake.
 */
export async function openSession(auth: SessionAuth, env: T3Env = "testnet", opts: { nodeUrl?: string } = {}): Promise<Session> {
  setEnvironment(env);
  if (opts.nodeUrl) setNodeUrl(opts.nodeUrl);
  const [wasmComponent, trustAnchor] = await Promise.all([loadWasmComponent(), resolveTrustAnchor(env, opts.nodeUrl ? { baseUrl: opts.nodeUrl } : undefined)]);
  const nodeUrl = getNodeUrl();
  const handlers = auth.kind === "eth" ? { EthSign: metamask_sign(eth_get_address(auth.privateKey), undefined, auth.privateKey) } : undefined;
  const client = new T3nClient({ baseUrl: nodeUrl, wasmComponent, trustAnchor, handlers });
  await client.handshake();
  const input =
    auth.kind === "eth"
      ? createEthAuthInput(eth_get_address(auth.privateKey))
      : createEmailOtpAuthInput({ email: auth.email, getOtpCode: auth.getOtpCode, locale: auth.locale });
  const did = (await client.authenticate(input)).value;
  const session: Session = { client, did, nodeUrl };
  if (auth.kind === "eth") {
    session.tenant = new TenantClient({ t3n: client, baseUrl: nodeUrl, tenantDid: did });
  }
  return session;
}
