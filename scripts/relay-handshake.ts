// Opens the credential-free part of a T3 session (verified trust anchor + handshake) through the app's /t3 relay,
// the same path the browser uses. Usage: tsx scripts/relay-handshake.ts [relayUrl]   (default http://localhost:3111/t3)
import { T3nClient, loadWasmComponent, resolveTrustAnchor, setEnvironment, setNodeUrl } from "@terminal3/t3n-sdk";

const relay = (process.argv[2] ?? "http://localhost:3111/t3").replace(/\/+$/, "");
setEnvironment("testnet");
setNodeUrl(relay);
const [wasmComponent, trustAnchor] = await Promise.all([loadWasmComponent(), resolveTrustAnchor("testnet", { baseUrl: relay })]);
const t0 = performance.now();
await new T3nClient({ baseUrl: relay, wasmComponent, trustAnchor }).handshake();
console.log(`handshake through ${relay} ok in ${Math.round(performance.now() - t0)} ms (from Node; the SDK resolved a trust anchor and completed the handshake, which this script does not independently check)`);
