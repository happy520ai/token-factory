// End-to-end proof that a ≥21-turn payload now travels intact (old code trimmed to 16).
// Run: node scripts/verify-turn-trim.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = fs.readFileSync(path.join(root, "data/zcode-token.txt"), "utf8").trim();

const messages = [
  { role: "system", content: "You are a coding agent. Answer from the conversation." },
  { role: "user", content: "暗号是 ZEBRA-42。请只回答：记住了" },
  { role: "assistant", content: "记住了" },
];
for (let i = 0; i < 24; i++) {
  messages.push({ role: "user", content: `填充轮次 ${i}：说一句无关紧要的话` });
  messages.push({ role: "assistant", content: `好的 ${i}` });
}
messages.push({ role: "user", content: "现在请回答：暗号是什么？只输出暗号本身。" });

const userTurns = messages.filter((m) => m.role === "user").length;
const t0 = Date.now();
const res = await fetch("http://127.0.0.1:8480/gw/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "magpie/xingchi/gpt-6.1-sol", stream: false, max_tokens: 64, messages }),
  signal: AbortSignal.timeout(180_000),
});
const text = await res.text();
let answer = "";
try {
  const j = JSON.parse(text);
  answer = j.choices?.[0]?.message?.content ?? JSON.stringify(j.error ?? j).slice(0, 200);
} catch {
  answer = text.slice(0, 200);
}
console.log(`userTurns sent=${userTurns} http ${res.status} ${Date.now() - t0}ms`);
console.log(`answer: ${String(answer).trim().slice(0, 120)}`);
console.log(/ZEBRA-42/.test(String(answer)) ? "PASS: 首回合暗号仍在上下文里（未被截断）" : "FAIL: 上下文被砍掉了");
