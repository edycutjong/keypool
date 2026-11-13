import type { Metadata, Viewport } from "next";
import { Bodoni_Moda, IBM_Plex_Mono, Instrument_Sans } from "next/font/google";
import Link from "next/link";
import "./globals.css";

const display = Bodoni_Moda({ subsets: ["latin"], style: ["normal", "italic"], display: "swap", variable: "--f-display" });
const body = Instrument_Sans({ subsets: ["latin"], display: "swap", variable: "--f-body" });
const data = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "600"], display: "swap", variable: "--f-data" });

export const metadata: Metadata = {
  title: "Keypool — share one API key, members never see it",
  description: "Share one LLM API key with your team or class. Each person signs in with their email and gets their own capped seat. Terminal 3 testnet.",
};
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${body.variable} ${data.variable}`}>
      <body>
        <header className="top">
          <Link href="/" className="brand">Keypool</Link>
          <nav aria-label="Main">
            <Link href="/pool/new">Create a pool</Link>
            <Link href="/traction">Traction</Link>
            <Link href="/judge">For judges</Link>
          </nav>
        </header>
        <main>{children}</main>
        <footer className="foot">
          Terminal 3 <strong>testnet</strong> · sign-in proves a verified email, not a unique person · replies are not streamed (30 s limit)
        </footer>
      </body>
    </html>
  );
}
