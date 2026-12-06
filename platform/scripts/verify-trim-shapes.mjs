// Post-restart verification for the three shapes that used to die on 星驰.
// Run: node scripts/verify-trim-shapes.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = fs.readFileSync(path.join(root, "data/zcode-token.txt"), "utf8").trim();
const URL_HUB = "http://127.0.0.1:8480/gw/v1/chat/completions";
const MODEL = "magpie/xingchi/gpt-6.1-sol";

async function ask(label, messages, expect) {
  const t0 = Date.now();
  const res = await fetch(URL_HUB, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, stream: false, max_tokens: 64, messages }),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await res.text();
  let answer = "";
  try {
    const j = JSON.parse(text);
    answer = j.choices?.[0]?.message?.content ?? JSON.stringify(j.error ?? j).slice(0, 160);
  } catch {
    answer = text.slice(0, 160);
  }
  const got = String(answer).trim();
  const ok = res.status === 200 && expect.test(got);
  console.log(`${ok ? "PASS" : "FAIL"} ${label} | http ${res.status} | ${Date.now() - t0}ms | ${got.slice(0, 70)}`);
  return ok;
}

const results = [];

// 1) long history, many user turns — context must survive
{
  const messages = [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "暗号是 ZEBRA-42。只回答：记住了" },
    { role: "assistant", content: "记住了" },
  ];
  for (let i = 0; i < 24; i++) {
    messages.push({ role: "user", content: `填充 ${i}` });
    messages.push({ role: "assistant", content: `好 ${i}` });
  }
  messages.push({ role: "user", content: "暗号是什么？只输出暗号。" });
  results.push(await ask("26 user 轮", messages, /ZEBRA-42/));
}

// 2) one user turn, 150 tool rounds — the shape that broke at 22:35
{
  const messages = [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "任务代号 KESTREL-9。开始重构，先读文件。" },
  ];
  for (let i = 0; i < 150; i++) {
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [
        { id: `call_${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"src/file${i}.ts"}` } },
      ],
    });
    messages.push({ role: "tool", tool_call_id: `call_${i}`, content: `file${i}.ts: export const a${i} = ${i};` });
  }
  results.push(await ask("单回合 150 次工具调用（assistant 超 100）", messages, /KESTREL|重构|继续|文件|读/));
}

// 3) tool-heavy then a fresh question — recap must carry the dropped task
{
  const messages = [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "任务代号 KESTREL-9。只回答：记住了" },
    { role: "assistant", content: "记住了" },
  ];
  for (let i = 0; i < 120; i++) {
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [
        { id: `c${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"src/file${i}.ts"}` } },
      ],
    });
    messages.push({ role: "tool", tool_call_id: `c${i}`, content: `file${i}.ts: export const a${i} = ${i};` });
  }
  messages.push({ role: "user", content: "任务代号是什么？只输出代号。" });
  results.push(await ask("工具段 120 轮 + 新问题", messages, /KESTREL-9/));
}

console.log(results.every(Boolean) ? "ALL PASS" : "SOME FAILED");
