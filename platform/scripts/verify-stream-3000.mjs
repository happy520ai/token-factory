// Forces a generation longer than the old 60 s flush window to prove the
// buffered+heartbeat path keeps retry protection for slow answers.
// Run: node scripts/verify-stream-3000.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = fs.readFileSync(path.join(root, "data/zcode-token.txt"), "utf8").trim();

const t0 = Date.now();
const res = await fetch("http://127.0.0.1:8480/gw/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" },
  body: JSON.stringify({
    model: "magpie/xingchi/gpt-6.1-sol",
    stream: true,
    max_tokens: 9000,
    messages: [
      { role: "system", content: "You are a coding agent. Answer in full." },
      { role: "user", content: "写一篇约 3000 字的中文技术长文：从拥塞控制讲到现代数据中心网络。只输出正文。" },
    ],
  }),
  signal: AbortSignal.timeout(400_000),
});

let firstByte = null;
let text = "";
let chunks = 0;
let heartbeats = 0;
const reader = res.body.getReader();
const decoder = new TextDecoder();
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  if (firstByte === null) firstByte = Date.now() - t0;
  const piece = decoder.decode(value, { stream: true });
  text += piece;
  chunks += 1;
  heartbeats += (piece.match(/: keepalive/g) ?? []).length;
}
const done = /\[DONE\]|response\.completed/.test(text);
const chars = (text.match(/"content":"((?:\\.|[^"\\])*)"/g) ?? []).reduce((n, m) => n + m.length, 0);
console.log(
  `http=${res.status} firstByte=${firstByte}ms total=${Date.now() - t0}ms chunks=${chunks} heartbeats=${heartbeats} done=${done} contentChars=${chars}`,
);
console.log(done && chars > 1000 ? "PASS: 慢答案也被完整保住" : "FAIL: 流被截断");
