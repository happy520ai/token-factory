// Finds xingchi keys whose account only speaks Chat Completions. Agent traffic
// always carries tools, and the upstream refuses those on such accounts with
// "gpt-6.1-sol requires Responses for tool calls; this account only supports
// Chat Completions" — so those keys are dead weight in the pool.
// Run: node scripts/audit-chatonly-keys.mjs [--pace=1100]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfg = JSON.parse(fs.readFileSync(path.join(root, "data/engines/magpie/config/magpie/providers.json"), "utf8"));
const list = Array.isArray(cfg.providers) ? cfg.providers : Object.values(cfg.providers ?? {});
const provider = list.find((p) => p.id === "xingchi");
const pace = Number(process.argv[2]?.match(/--pace=(\d+)/)?.[1] ?? 1100);

const keys = provider.keys.map((k, index) => ({
  index,
  key: k.key,
  ref: crypto.createHash("sha256").update(k.key).digest("hex").slice(0, 10),
}));

const tools = [
  {
    type: "function",
    name: "read_file",
    description: "read a file",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHAT_ONLY = /only supports Chat Completions|requires Responses for tool calls/i;

async function probe(key) {
  const t0 = Date.now();
  try {
    const res = await fetch("https://xingchiapi.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "codex_cli_rs/0.20.0" },
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: false, input: "hi", tools }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = (await res.text()).slice(0, 400);
    return { status: res.status, text, ms: Date.now() - t0 };
  } catch (error) {
    return { status: -1, text: `${error.name}`, ms: Date.now() - t0 };
  }
}

const chatOnly = [];
const ok = [];
const other = [];
for (const entry of keys) {
  const r = await probe(entry.key);
  if (CHAT_ONLY.test(r.text)) {
    chatOnly.push(entry.ref);
    console.log(`#${String(entry.index).padStart(3, "0")} ${entry.ref} CHAT-ONLY`);
  } else if (r.status === 200) {
    ok.push(entry.ref);
  } else {
    other.push({ ref: entry.ref, status: r.status, text: r.text.slice(0, 90).replace(/\n/g, " ") });
  }
  await sleep(pace);
}

console.log(`\nok=${ok.length} chatOnly=${chatOnly.length} other=${other.length}`);
if (other.length) console.log("other:", JSON.stringify(other.slice(0, 5)));
const out = path.join(root, "data", "tmp", `xingchi-chatonly-${Date.now()}.json`);
fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), chatOnly, ok: ok.length, other }, null, 1));
console.log("chatOnly refs:", chatOnly.join(","));
console.log("report:", out);
