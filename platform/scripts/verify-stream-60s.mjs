// Long generation through the hub: the shape that died at ~21 s with
// "Upstream HTTP/2 stream failed" when Magpie rode the v2rayN proxy.
// Run: node scripts/verify-stream-60s.mjs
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
    max_tokens: 4000,
    messages: [
      { role: "system", content: "You are a coding agent. Answer in full." },
      { role: "user", content: "写一篇约 1200 字的中文技术说明：TCP 拥塞控制的历史与演进。只输出正文。" },
    ],
  }),
  signal: AbortSignal.timeout(240_000),
});

let firstByte = null;
let text = "";
let chunks = 0;
let lastByteAt = 0;
const reader = res.body.getReader();
const decoder = new TextDecoder();
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  if (firstByte === null) firstByte = Date.now() - t0;
  text += decoder.decode(value, { stream: true });
  chunks += 1;
  lastByteAt = Date.now() - t0;
}
const done = /\[DONE\]|response\.completed/.test(text);
const chars = (text.match(/"content":"((?:\\.|[^"\\])*)"/g) ?? []).reduce((n, m) => n + m.length, 0);
console.log(`http=${res.status} firstByte=${firstByte}ms lastByte=${lastByteAt}ms total=${Date.now() - t0}ms chunks=${chunks} done=${done} contentChars=${chars}`);
console.log(done && chars > 2000 ? "PASS: 长流完整落地" : "FAIL: 流被截断");
