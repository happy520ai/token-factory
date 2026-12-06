// Does the "已回复 100 轮" refusal count ASSISTANT messages in the payload?
// A: 101 assistant + 1 user, fresh session -> expect fast refusal if payload-counted
// B: 50 assistant + 1 user, fresh session -> expect 200
// Run: node scripts/probe-turn-assistant-cap.mjs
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
  "User-Agent": "codex_cli_rs/0.20.0",
};

async function go(label, assistants) {
  const input = [];
  for (let i = 0; i < assistants; i++) {
    input.push({ role: "user", content: `问 ${i}` });
    input.push({ role: "assistant", content: `答 ${i}` });
  }
  input.push({ role: "user", content: "继续" });
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/responses`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: false, input }),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    let hint = "";
    try {
      const j = JSON.parse(text);
      hint = (j.error && (j.error.message || j.error.code)) || j.status || "ok";
    } catch {
      hint = text.slice(0, 80);
    }
    console.log(`${label} assistants=${assistants} http ${res.status} ${Date.now() - t0}ms | ${String(hint).slice(0, 130)}`);
  } catch (err) {
    console.log(`${label} EXC ${err.name} ${String(err.message).slice(0, 60)}`);
  }
}

const sid = `acap-${Date.now()}`;
await go("A", 100); // 100 assistants + final user = 100 model replies in payload
await go("B", 50);
console.log("done");
