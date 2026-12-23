import path from "node:path";
import type { NextConfig } from "next";

const root = path.join(import.meta.dirname, "..");

const nextConfig: NextConfig = {
  devIndicators: false,
  // server/ and t3/ are sibling workspaces written for Node ESM (`./x.js` imports of .ts files).

  // The T3 SDK loads its WASM component from its own dist/ folder at run time, so on the server it stays
  // a real node_modules package instead of being bundled, and the .wasm files are traced in by name.
  serverExternalPackages: ["@terminal3/t3n-sdk"],
  outputFileTracingRoot: root,
  // /traction reads the daily evidence commits from the repo's evidence/ folder at request time.
  outputFileTracingIncludes: { "/api/*": ["../node_modules/@terminal3/**/*.wasm"], "/p/*": ["../node_modules/@terminal3/**/*.wasm"], "/traction": ["../evidence/**/*"], "/judge": ["../evidence/**/*"] },
  turbopack: { root },
  poweredByHeader: false,
  // The landing page is one static file (public/landing/index.html); "/" serves it before the app routes.
  async rewrites() {
    return { beforeFiles: [{ source: "/", destination: "/landing/index.html" }], afterFiles: [], fallback: [] };
  },
  async headers() {
    const csp = ["default-src 'self'", "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'"].join("; ");
    return [{ source: "/:path*", headers: [
      { key: "Content-Security-Policy", value: csp },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "no-referrer" },
    ] }];
  },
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
