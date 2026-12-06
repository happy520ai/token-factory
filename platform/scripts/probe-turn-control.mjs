// Control run: same session id vs no session id, thin calls with pacing.
// Run: node scripts/probe-turn-control.mjs <same|none|fresh> [count] [gapMs]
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

const mode = process.argv[2] ?? "same";
const count = Number(process.argv[3] ?? 12);
const gap = Number(process.argv[4] ?? 2500);
const shared = `ctl-${Date.now()}`;

function headers(i) {
  const h = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    "User-Agent": "codex_cli_rs/0.20.0",
  };
  if (mode === "same") h.session_id = shared;
  if (mode === "fresh") h.session_id = `${shared}-${i}`;
  return h;
}

const codes = [];
for (let i = 1; i <= count; i++) {
  const t0 = Date.now();
  let status = -1;
  let hint = "";
  try {
    const res = await fetch(`${base}/responses`, {
      method: "POST",
      headers: headers(i),
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: false, input: [{ role: "user", content: `ping ${i}` }] }),
      signal: AbortSignal.timeout(60_000),
    });
    status = res.status;
    const text = await res.text();
    if (status >= 400) {
      try {
        const j = JSON.parse(text);
        hint = String((j.error && (j.error.message || j.error.code)) || j.message || text.slice(0, 90));
      } catch {
        hint = text.slice(0, 90);
      }
    }
  } catch (err) {
    hint = `EXC ${err.name}`;
  }
  codes.push(status);
  console.log(`${mode} #${String(i).padStart(2, "0")} http ${status} ${Date.now() - t0}ms ${hint ? "| " + hint.slice(0, 120) : ""}`);
  if (status >= 400) break;
  await new Promise((r) => setTimeout(r, gap));
}
console.log(`${mode} sequence: ${codes.join(",")}`);
