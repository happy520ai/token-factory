// Regression: a 105-model-turn refusal must NOT bench the key any more
// (Magpie used to record it as a quota notice and rest the key for 10 min,
// which emptied the 82-key pool). Run: node scripts/verify-no-rest-on-cap.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const log = fs.readFileSync(path.join(root, "data/logs/magpie.log"), "utf8");
const webKey = [...log.matchAll(/\?k=([0-9a-f]{32})/g)].pop()?.[1];
if (!webKey) throw new Error("magpie web key not found in log");

const providerState = async () => {
  const res = await fetch("http://127.0.0.1:3430/api/providers", {
    headers: { Cookie: `magpie_web_3430=${webKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(8000),
  });
  const provider = (await res.json()).providers.find((p) => p.id === "xingchi");
  const byWhy = {};
  for (const key of provider.keyList ?? []) {
    const why = key.rest ? key.rest.why || "?" : "none";
    byWhy[why] = (byWhy[why] ?? 0) + 1;
  }
  return byWhy;
};

const before = await providerState();
console.log("before:", JSON.stringify(before));

// 100 assistant items + one user turn = the conversation-turn cap on the payload.
const input = [];
for (let i = 0; i < 100; i++) input.push({ role: "user", content: `q${i}` }, { role: "assistant", content: `a${i}` });
input.push({ role: "user", content: "continue" });

const t0 = Date.now();
const res = await fetch("http://127.0.0.1:3425/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${webKey}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "xingchi/gpt-6.1-sol", stream: false, messages: input }),
  signal: AbortSignal.timeout(60_000),
});
const text = await res.text();
console.log(`cap probe -> http ${res.status} ${Date.now() - t0}ms | ${text.slice(0, 110).replace(/\n/g, " ")}`);

await new Promise((r) => setTimeout(r, 2_500));
const after = await providerState();
console.log("after :", JSON.stringify(after));
const rested = Object.entries(after).filter(([why]) => why !== "none").reduce((n, [, c]) => n + c, 0);
console.log(rested === 0 ? "PASS: 上限拒绝不再把 key 打成 rest" : `FAIL: ${rested} 把 key 被 rest`);
