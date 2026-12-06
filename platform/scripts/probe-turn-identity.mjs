// Which identity makes 星驰 count 20 turns? Compare session headers on /v1/responses.
// Run: node scripts/probe-turn-identity.mjs <header-name> [max]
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

const headerName = process.argv[2] ?? "session_id";
const max = Number(process.argv[3] ?? 22);
const sid = `idn-${headerName}-${Date.now()}`;

async function call(turns) {
  const body = {
    model: "gpt-6.1-sol",
    stream: false,
    instructions: "You are a coding agent.",
    input: turns.flatMap((t, i) => [
      { role: "user", content: `step ${i}: list the next number after ${i}` },
      { role: "assistant", content: `the next number is ${i + 1}` },
    ]),
  };
  // keep the turn count honest: 2 messages per turn, last one a user turn
  body.input.push({ role: "user", content: "continue" });
  const headers = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "User-Agent": "codex_cli_rs/0.20.0",
  };
  if (headerName !== "none") headers[headerName] = sid;
  const t0 = Date.now();
  const res = await fetch(`${base}/responses`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let hint = "";
  try {
    const j = JSON.parse(text);
    hint = (j.error && (j.error.message || j.error.code || JSON.stringify(j.error))) || "ok";
  } catch {
    hint = text.slice(0, 80);
  }
  return { status: res.status, ms: Date.now() - t0, hint: String(hint).slice(0, 150), userTurns: turns.length + 1 };
}

for (let n = 1; n <= max; n++) {
  const turns = Array.from({ length: n }, (_, i) => i);
  const r = await call(turns);
  console.log(`${headerName} n=${String(n).padStart(2, "0")} userTurns=${r.userTurns} http ${r.status} ${r.ms}ms | ${r.hint}`);
  if (r.status >= 400) {
    console.log(`REFUSED at userTurns=${r.userTurns} with ${headerName}=${sid}`);
    break;
  }
}
console.log("done");
