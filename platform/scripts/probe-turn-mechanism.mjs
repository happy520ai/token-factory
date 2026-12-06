// Decide: is the 20-turn refusal body-count based or cumulative-per-session-id?
// T1 = one fat call (25 user turns) carrying a session header.
// T2 = 24 thin calls (1 user turn each) under one session header.
// Run: node scripts/probe-turn-mechanism.mjs [headerName]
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

function headers() {
  const h = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "User-Agent": "codex_cli_rs/0.20.0",
  };
  if (headerName !== "none") h[headerName] = `probe-${headerName}-${Date.now()}`;
  return h;
}

async function call(body, hdr) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${base}/responses`, {
      method: "POST",
      headers: hdr,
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
    return { status: res.status, ms: Date.now() - t0, hint: String(hint).slice(0, 160) };
  } catch (err) {
    return { status: -1, ms: Date.now() - t0, hint: `EXC ${err.name} ${String(err.message).slice(0, 60)}` };
  }
}

const H = headers();
console.log(`mode=${headerName} header=${JSON.stringify(H[headerName] ?? null)}`);

// T1: fat single call, 25 user turns
const fat = {
  model: "gpt-6.1-sol",
  stream: false,
  input: Array.from({ length: 25 }, (_, i) => ({ role: "user", content: `q${i}` })),
};
const t1 = await call(fat, H);
console.log(`T1 fat(25 user turns) http ${t1.status} ${t1.ms}ms | ${t1.hint}`);

// T2: 24 thin calls under the same session header
const sid = H[headerName];
const H2 = { ...headers() };
if (headerName !== "none") H2[headerName] = sid;
let refusedAt = 0;
for (let i = 1; i <= 24; i++) {
  const r = await call({ model: "gpt-6.1-sol", stream: false, input: [{ role: "user", content: `ping ${i}` }] }, H2);
  if (i <= 3 || i >= 18 || r.status >= 400) {
    console.log(`T2 #${String(i).padStart(2, "0")} http ${r.status} ${r.ms}ms | ${r.hint}`);
  }
  if (r.status >= 400) {
    refusedAt = i;
    break;
  }
}
console.log(refusedAt ? `T2 REFUSED at call #${refusedAt} -> cumulative per ${headerName}` : "T2 24 calls all 200 -> no cumulative cap");
console.log("done");
