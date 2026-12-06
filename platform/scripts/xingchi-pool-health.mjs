// Read-only health snapshot of the xingchi pool: keys, live rest state, and
// (optionally) balances straight from the provider's /v1/usage endpoint.
// Run: node scripts/xingchi-pool-health.mjs [--balances=8] [--json]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const balanceCount = Number(args.find((a) => a.startsWith("--balances="))?.split("=")[1] ?? 0);
const asJson = args.includes("--json");

const configDir = path.join(root, "data/engines/magpie/config/magpie");
const cfg = JSON.parse(fs.readFileSync(path.join(configDir, "providers.json"), "utf8"));
const list = Array.isArray(cfg.providers) ? cfg.providers : Object.values(cfg.providers ?? {});
const provider = list.find((p) => p.id === "xingchi");
if (!provider) throw new Error("xingchi provider not found");

const log = fs.readFileSync(path.join(root, "data/logs/magpie.log"), "utf8");
const webKey = [...log.matchAll(/\?k=([0-9a-f]{32})/g)].pop()?.[1];

const keys = provider.keys.map((k, index) => ({
  index,
  key: k.key,
  ref: crypto.createHash("sha256").update(k.key).digest("hex").slice(0, 10),
}));

let keyList = [];
if (webKey) {
  try {
    const res = await fetch("http://127.0.0.1:3430/api/providers", {
      headers: { Cookie: `magpie_web_3430=${webKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    const remote = (await res.json()).providers.find((p) => p.id === "xingchi");
    keyList = remote?.keyList ?? [];
    provider.limitRestOff = remote?.limitRestOff ?? provider.limitRestOff;
  } catch {
    // Magpie web page not reachable: report config-only view
  }
}

const rests = {};
for (const entry of keyList) {
  const why = entry.rest ? entry.rest.why || "?" : "none";
  rests[why] = (rests[why] ?? 0) + 1;
}

const balances = [];
if (balanceCount > 0) {
  for (const entry of keys.slice(0, balanceCount)) {
    try {
      const res = await fetch("https://xingchiapi.com/v1/usage", {
        headers: { Authorization: `Bearer ${entry.key}`, "User-Agent": "opencode/0.1.0" },
        signal: AbortSignal.timeout(15_000),
      });
      const json = await res.json();
      balances.push({ ref: entry.ref, balance: Number(json.balance ?? 0) });
    } catch (error) {
      balances.push({ ref: entry.ref, balance: null, error: String(error).slice(0, 60) });
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}

const snapshot = {
  at: new Date().toISOString(),
  keys: keys.length,
  liveKeys: keyList.length || null,
  rests,
  limitRestOff: provider.limitRestOff === true,
  routing: provider.routing,
  balances: balances.length ? balances : undefined,
  balanceTotal: balances.length ? balances.reduce((n, b) => n + (b.balance ?? 0), 0) : undefined,
};

if (asJson) {
  console.log(JSON.stringify(snapshot, null, 1));
} else {
  console.log(`xingchi 池 @ ${snapshot.at}`);
  console.log(`  配置 key 数: ${snapshot.keys}${snapshot.liveKeys ? ` · Magpie 在线 key: ${snapshot.liveKeys}` : ""}`);
  console.log(`  rest 分布: ${JSON.stringify(rests)}`);
  console.log(`  limitRestOff: ${snapshot.limitRestOff} · routing: ${snapshot.routing}`);
  if (snapshot.balances) {
    console.log(`  抽样余额: ${snapshot.balances.map((b) => `${b.ref}=${b.balance ?? "?"}`).join(" ")}`);
    console.log(`  抽样合计: $${snapshot.balanceTotal.toFixed(2)}`);
  }
}
