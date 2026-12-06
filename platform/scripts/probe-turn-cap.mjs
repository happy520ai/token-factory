// Probe how the "20 turn" refusal for xingchi/gpt-6.1-sol is actually counted.
// Run: node scripts/probe-turn-cap.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfg = JSON.parse(
  fs.readFileSync(path.join(root, "data/engines/magpie/config/magpie/providers.json"), "utf8"),
);
const list = Array.isArray(cfg.providers) ? cfg.providers : Object.values(cfg.providers ?? {});
const provider = list.find((x) => x.id === "xingchi");
const key = provider.keys[0].key;
const base = (provider.responses || "https://xingchiapi.com/v1").replace(/\/$/, "");

const HEADERS = {
  Authorization: `Bearer ${key}`,
  "Content-Type": "application/json",
  "User-Agent": "opencode/0.1.0",
};

const turns = (n, pad = "") =>
  Array.from({ length: n }, (_, i) => ({ role: "user", content: `turn ${i} ${pad}`.trim() }));

async function go(label, url, body, headers) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: headers ?? HEADERS,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    let hint = "";
    try {
      const j = JSON.parse(text);
      hint = (j.error && (j.error.message || j.error.code || JSON.stringify(j.error))) || j.status || "ok";
    } catch {
      hint = text.slice(0, 90);
    }
    console.log(`${label} | http ${res.status} | ${Date.now() - t0}ms | ${String(hint).slice(0, 180)}`);
  } catch (err) {
    console.log(`${label} | EXC ${err.name} ${String(err.message).slice(0, 70)}`);
  }
}

const SID = `probe-${Date.now()}`;
const tools = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "read a file",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
];

await go("R1 responses 25u prompt_cache_key", `${base}/responses`, {
  model: "gpt-6.1-sol",
  stream: false,
  input: turns(25),
  prompt_cache_key: SID,
});
await go("R2 responses 25u user-field", `${base}/responses`, {
  model: "gpt-6.1-sol",
  stream: false,
  input: turns(25),
  user: SID,
});
await go("R3 responses 25u x-session-id", `${base}/responses`, {
  model: "gpt-6.1-sol",
  stream: false,
  input: turns(25),
}, { ...HEADERS, "x-session-id": SID });
await go("C1 chat 25u", `${base}/chat/completions`, {
  model: "gpt-6.1-sol",
  stream: false,
  max_tokens: 16,
  messages: turns(25),
});
await go("C2 chat 25u +tools", `${base}/chat/completions`, {
  model: "gpt-6.1-sol",
  stream: false,
  max_tokens: 16,
  messages: turns(25, "read the file"),
  tools,
  tool_choice: "auto",
});
await go("C3 chat 60u padded", `${base}/chat/completions`, {
  model: "gpt-6.1-sol",
  stream: false,
  max_tokens: 16,
  messages: turns(60, "x".repeat(200)),
});
console.log("done");
