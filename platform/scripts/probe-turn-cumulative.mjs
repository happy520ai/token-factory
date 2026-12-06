// The key is read from the environment on purpose: it rotates whenever Magpie
// restarts, and a hardcoded copy would go stale and leak a live secret.
// Get it from data/logs/magpie.log (`magpie web on http://127.0.0.1:3430/?k=...`).
// Run: MAGPIE_WEB_KEY=... node scripts/probe-turn-cumulative.mjs [3425|8480]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const which = process.argv[2] ?? "3425";
const WEB_KEY = process.env.MAGPIE_WEB_KEY ?? "";
const zToken = fs.readFileSync(path.join(root, "data/zcode-token.txt"), "utf8").trim();

const base = `http://127.0.0.1:${which}`;
const auth = which === "8480" ? `Bearer ${zToken}` : `Bearer ${WEB_KEY}`;
if (which !== "8480" && !WEB_KEY) {
  console.error("MAGPIE_WEB_KEY is required for the 3425 probe (see data/logs/magpie.log)");
  process.exit(2);
}
const url = which === "8480" ? `${base}/gw/v1/chat/completions` : `${base}/v1/chat/completions`;
const model = which === "8480" ? "magpie/xingchi/gpt-6.1-sol" : "xingchi/gpt-6.1-sol";
const N = Number(process.argv[3] ?? 24);

async function once(i, sid, history) {
  const t0 = Date.now();
  const body = {
    model,
    stream: false,
    max_tokens: 8,
    messages: [...history, { role: "user", content: `ping ${i}` }],
  };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json", "x-session-id": sid },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    let hint = "";
    try {
      const j = JSON.parse(text);
      hint = (j.error && (j.error.message || j.error.code || JSON.stringify(j.error))) || "ok";
    } catch {
      hint = text.slice(0, 90);
    }
    console.log(
      `${which} #${String(i).padStart(2, "0")} turns=${body.messages.filter((m) => m.role === "user").length}` +
        ` http ${res.status} ${Date.now() - t0}ms | ${String(hint).slice(0, 150)}`,
    );
    return res.status;
  } catch (err) {
    console.log(`${which} #${i} EXC ${err.name} ${String(err.message).slice(0, 60)}`);
    return -1;
  }
}

// A: growing history under one session id (mimics a real long conversation)
const SID_A = `cum-${Date.now()}`;
const hist = [];
for (let i = 1; i <= N; i++) {
  const status = await once(i, SID_A, hist);
  if (status >= 400) {
    console.log(`A: refused at call #${i} (user turns in body = ${i})`);
    break;
  }
  hist.push({ role: "user", content: `ping ${i}` }, { role: "assistant", content: `pong ${i}` });
}

// B: constant single-turn body, same session id (tests cumulative counting)
const SID_B = `flat-${Date.now()}`;
for (let i = 1; i <= N; i++) {
  const status = await once(i, SID_B, []);
  if (status >= 400) {
    console.log(`B: refused at call #${i} with a 1-turn body -> cumulative per session id`);
    break;
  }
}
console.log("done");
