// apifuli 单账号锁定测速对照
//
// 用法：node scripts/apifuli-pin-bench.mjs <账号名...>
//
// 原理：给模型写 order 策略 + accountOrder 只放指定账号 → 头账号独占，
// 所有网关请求都走它。测完恢复 rotate profile（由路由策略下轮重算）。
// 用来区分「某账号被上游限流/变慢」与「引擎路径问题」。
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createDecipheriv } from "node:crypto";

const args = process.argv.slice(2);
if (!args.length) {
  console.log("用法：node scripts/apifuli-pin-bench.mjs <账号名> [账号名...] [--runs N]");
  process.exit(1);
}
const runs = Math.max(1, Number((args.find((a) => a.startsWith("--runs=")) || "--runs=2").split("=")[1]));
const names = args.filter((a) => !a.startsWith("--"));

const masterKey = readFileSync("data/master.key", "utf8").trim();
const pdb = new DatabaseSync("data/platform.db", { readOnly: true });
const row = pdb.prepare("select value from kv where key = ?").get("secret:agent2api_api_key");
pdb.close();
const [prefix, iv, tag, ct] = row.value.split(":");
const dc = createDecipheriv("aes-256-gcm", Buffer.from(masterKey, "hex"), Buffer.from(iv, "base64url"));
dc.setAuthTag(Buffer.from(tag, "base64url"));
const engineKey = Buffer.concat([dc.update(Buffer.from(ct, "base64url")), dc.final()]).toString("utf8");
const eh = { authorization: `Bearer ${engineKey}`, "x-api-key": engineKey, "content-type": "application/json" };
const gwToken = readFileSync("data/zcode-token.txt", "utf8").trim();

const MODEL = "apifuli-gpt-6.1-sol";
const PROVIDER = "custom-ce8a59e92a40";

const accRes = await fetch("http://127.0.0.1:3065/api/accounts", { headers: eh });
const accBody = await accRes.json();
const accounts = accBody.accounts ?? accBody.data?.accounts ?? [];

async function pin(accountId) {
  const profile = {
    providerScope: "all",
    providers: [PROVIDER],
    disabledProviders: [],
    accountOrder: { [PROVIDER]: [accountId] },
    excludedAccounts: [],
    strategy: "order",
    sticky: "off",
  };
  const res = await fetch("http://127.0.0.1:3065/api/routing/profile", {
    method: "PUT", headers: eh, body: JSON.stringify({ model: MODEL, profile }),
  });
  return res.status;
}

async function restore() {
  const res = await fetch("http://127.0.0.1:3065/api/routing/profile", {
    method: "PUT", headers: eh, body: JSON.stringify({ model: MODEL, profile: null }),
  });
  return res.status;
}

async function callGateway() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 120000);
  const t0 = Date.now();
  try {
    const res = await fetch("http://127.0.0.1:8480/gw/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${gwToken}`, "content-type": "application/json", "x-session-id": `pin-${Date.now()}` },
      body: JSON.stringify({
        model: `pool/${MODEL}`,
        messages: [{ role: "user", content: "只回复两个字：可用" }],
        max_tokens: 16, stream: false,
      }),
      signal: controller.signal,
    });
    await res.text();
    return { status: res.status, ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, ms: Date.now() - t0, err: e.message.slice(0, 40) };
  } finally {
    clearTimeout(timer);
  }
}

for (const name of names) {
  const account = accounts.find((a) => a.name === name);
  if (!account) { console.log(`${name}：找不到账号，跳过`); continue; }
  const status = await pin(account.id);
  if (status !== 200) { console.log(`${name}：锁定失败 HTTP ${status}`); continue; }
  console.log(`\n=== ${name}（${account.id}）锁定测试 ===`);
  for (let i = 0; i < runs; i += 1) {
    const r = await callGateway();
    console.log(`  #${i + 1} HTTP=${r.status} ${r.ms}ms${r.err ? ` ${r.err}` : ""}`);
  }
}

const restored = await restore();
console.log(`\n已恢复 rotate profile：HTTP ${restored}（路由策略下轮会重算）`);
