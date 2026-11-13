"use client";
import { useState } from "react";

export default function Snippets({ baseUrl, apiKey, model }: { baseUrl: string; apiKey: string; model: string }) {
  const [tab, setTab] = useState<"curl" | "python" | "env">("curl");
  const [copied, setCopied] = useState(false);
  const text = {
    curl: `curl ${baseUrl}/chat/completions \\\n  -H "Authorization: Bearer ${apiKey}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"Say hello"}]}'`,
    python: `from openai import OpenAI\nclient = OpenAI(base_url="${baseUrl}", api_key="${apiKey}")\nr = client.chat.completions.create(model="${model}", messages=[{"role": "user", "content": "Say hello"}])\nprint(r.choices[0].message.content)`,
    env: `OPENAI_BASE_URL=${baseUrl}\nOPENAI_API_KEY=${apiKey}`,
  }[tab];
  async function copy() {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* select-and-copy by hand */ }
  }
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Snippet">
        {(["curl", "python", "env"] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>{t === "python" ? "Python" : t === "env" ? ".env" : "curl"}</button>
        ))}
      </div>
      <pre tabIndex={0}>{text}</pre>
      <button onClick={copy} className="ghost">{copied ? "Copied ✓" : "Copy"}</button>
    </div>
  );
}
