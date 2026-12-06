// One-pass health audit of every xingchi key in the Magpie pool.
// Paced (1.2 s) to stay under the burst limiter; reads only the head of each
// stream (rate_limits + created) then cancels, so the cost per key is tiny.
// Run: node scripts/audit-xingchi-pool.mjs [--pace=1200]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfg = JSON.parse(
  fs.readFileSync(path.join(root, "data/engines/magpie/config/magpie/providers.json"), "utf8"),
);
const list = Array.isArray(cfg.providers) ? cfg.providers : Object.values(cfg.providers ?? {});
const provider = list.find((x) => x.id === "xingchi");
const pace = Number(process.argv[2]?.match(/--pace=(\d+)/)?.[1] ?? 1200);

const keys = provider.keys.map((k, index) => ({
  index,
  key: k.key,
  ref: crypto.createHash("sha256").update(k.key).digest("hex").slice(0, 10),
}));
import crypto from "node:crypto";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(key) {
  const t0 = Date.now();
  let status = 0;
  let head = "";
  try {
    const res = await fetch("https://xingchiapi.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "User-Agent": "opencode/0.1.0",
      },
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, input: "hi" }),
      signal: AbortSignal.timeout(25_000),
    });
    status = res.status;
    if (!res.ok) {
      head = (await res.text()).slice(0, 200);
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const { done, value } = await reader.read();
        if (done) break;
        head += decoder.decode(value, { stream: true });
        if (/response\.created|response\.failed|"error"/.test(head)) break;
      }
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    return { status: -1, head: `${error.name}: ${String(error.message).slice(0, 80)}`, ms: Date.now() - t0 };
  }
  return { status, head, ms: Date.now() - t0 };
}

function classify({ status, head }) {
  const text = String(head ?? "");
  if (status === 200 && /response\.created/.test(text)) {
    const used = text.match(/"used_percent":(\d+)/)?.[1];
    return { verdict: "ok", used: used ? Number(used) : null };
  }
  if (status === 403 && /insufficient (account )?balance|Insufficient account balance/i.test(text)) return { verdict: "dead:balance" };
  if (status === 403 && /not active|USER_INACTIVE|账号已被停用/i.test(text)) return { verdict: "dead:inactive" };
  if (status === 403) return { verdict: "dead:403?" };
  if (status === 429 || /rate limit/i.test(text)) return { verdict: "throttled" };
  if (status >= 500) return { verdict: "transient:5xx" };
  if (/Upstream request failed/i.test(text)) return { verdict: "flap" };
  if (status === 0) return { verdict: "network" };
  return { verdict: `http${status}` };
}

const results = [];
for (const entry of keys) {
  const raw = await probe(entry.key);
  let verdict = classify(raw);
  // One recheck for transient shapes so a burst-limit flap is not misread as dead.
  if (verdict.verdict.startsWith("transient") || verdict.verdict === "flap" || verdict.verdict === "network" || verdict.verdict.startsWith("dead:403")) {
    await sleep(5_000);
    const again = await probe(entry.key);
    verdict = classify(again);
    results.push({ ...entry, ...again, ...verdict, rechecked: true });
  } else {
    results.push({ ...entry, ...raw, ...verdict });
  }
  console.log(
    `#${String(entry.index).padStart(2, "0")} ${verdict.verdict}${verdict.used != null ? ` used=${verdict.used}%` : ""} http${raw.status} ${raw.ms}ms`,
  );
  await sleep(pace);
}

const summary = {};
for (const r of results) summary[r.verdict] = (summary[r.verdict] ?? 0) + 1;
const out = path.join(root, "data", "tmp", `xingchi-key-audit-${Date.now()}.json`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), provider: "xingchi", total: keys.length, summary, results }, null, 1));
console.log("summary:", JSON.stringify(summary));
console.log("report:", out);
