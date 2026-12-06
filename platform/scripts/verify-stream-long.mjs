// Streaming end-to-end check: the shape that kept dying, but with stream:true
// (what ZCode actually sends). Prints first-byte latency, content presence and
// whether the SSE head inspection disturbed the stream.
// Run: node scripts/verify-stream-long.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = fs.readFileSync(path.join(root, "data/zcode-token.txt"), "utf8").trim();

const messages = [
  { role: "system", content: "You are a coding agent." },
  { role: "user", content: "任务代号 FALCON-31。只回答：记住了" },
  { role: "assistant", content: "记住了" },
];
for (let i = 0; i < 120; i++) {
  messages.push({
    role: "assistant",
    content: "",
    tool_calls: [
      { id: `k${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"src/f${i}.ts"}` } },
    ],
  });
  messages.push({ role: "tool", tool_call_id: `k${i}`, content: `f${i}.ts: export const v${i} = ${i};` });
}
messages.push({ role: "user", content: "任务代号是什么？只输出代号。" });

const t0 = Date.now();
const res = await fetch("http://127.0.0.1:8480/gw/v1/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" },
  body: JSON.stringify({ model: "magpie/xingchi/gpt-6.1-sol", stream: true, max_tokens: 64, messages }),
  signal: AbortSignal.timeout(300_000),
});

let firstByte = null;
let text = "";
let events = 0;
const reader = res.body.getReader();
const decoder = new TextDecoder();
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  if (firstByte === null) firstByte = Date.now() - t0;
  text += decoder.decode(value, { stream: true });
  events += 1;
}
const done = /\[DONE\]|response\.completed/.test(text);
const hasContent = /"content":"[^"]+/.test(text) || /output_text\.delta/.test(text);
const answer = (text.match(/"content":"((?:\\.|[^"\\])*)"/g) ?? []).join("").slice(0, 200);
console.log(`http=${res.status} firstByte=${firstByte}ms total=${Date.now() - t0}ms chunks=${events} done=${done} content=${hasContent}`);
console.log(`answer fragment: ${answer.replace(/\\n/g, " ").slice(0, 140)}`);
if (/FALCON-31/.test(text)) console.log("PASS: 被裁掉的代号经 recap 回来了");
else if (res.status === 200 && hasContent && done) console.log("PASS: 流完整（代号未出现在片段里，属模型措辞）");
else console.log("FAIL");
