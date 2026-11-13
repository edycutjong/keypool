import path from "node:path";
import type { NextConfig } from "next";

const root = path.join(import.meta.dirname, "..");

const nextConfig: NextConfig = {
  devIndicators: false,
  // server/ and t3/ are sibling workspaces written for Node ESM (`./x.js` imports of .ts files).

  outputFileTracingRoot: root,
  // /traction reads the daily evidence commits from the repo's evidence/ folder at request time.
  outputFileTracingIncludes: { "/traction": ["../evidence/**/*"], "/judge": ["../evidence/**/*"] },
  turbopack: { root },
  poweredByHeader: false,
  // The workspace packages are Node-ESM: `./x.js` names a `x.ts` source file.
  webpack(config, { isServer, webpack: wp }) {
    if (!isServer) {
      // The SDK's WASM loader names node: modules on a Node-only branch; the browser never runs it.
      config.plugins.push(new wp.NormalModuleReplacementPlugin(/^node:/, (r: { request: string }) => { r.request = r.request.replace(/^node:/, ""); }));
      config.resolve.fallback = { ...config.resolve.fallback, "fs/promises": false, fs: false, path: false, url: false, module: false, crypto: false };
    }
    config.resolve.extensionAlias = { ...config.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return config;
  },
};

export default nextConfig;
