#!/usr/bin/env node
// apifuli 100 轮真实注册压测：注册 → 建 GPT 分组密钥 → 验证 → 落盘。
//
// 每轮间隔 5 分钟（默认），跑满 100 轮约需 8 小时 20 分。
// 凭据 JSON 每轮用完即删，不在磁盘留存量。
// 密钥全部追加到 --keys-file（默认桌面 apifullkey），每行一把。
// 遇 429 立即停止整批，不重试、不规避限流。
//
// 用法：
//   node scripts/apifuli-register-100.mjs
//   node scripts/apifuli-register-100.mjs --interval-min=5 --rounds=100
//   node scripts/apifuli-register-100.mjs --keep-credentials
//
// 账号清单可预先提供（每行 邮箱<TAB>密码）；不给则自动生成随机邮箱。

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { provisionOnce, DEFAULT_BASE_URL } from "./apifuli-register-once.mjs";

const argValue = (name, fallback) => {
  const args = process.argv.slice(2);
  const inline = args.find((entry) => entry.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const ROUNDS = Number(argValue("rounds", "100"));
const INTERVAL_MIN = Number(argValue("interval-min", "5"));
const INTERVAL_MS = Math.round(INTERVAL_MIN * 60_000);
const KEYS_FILE = argValue("keys-file", join(homedir(), "Desktop", "apifullkey"));
const CREDENTIALS_DIR = argValue("credentials-dir", "F:/apifuli-accounts/credentials");
const REPORT_PATH = resolve(argValue("report", join(dirname(fileURLToPath(import.meta.url)), "../data/logs/apifuli-register-100-report.json")));
const ACCOUNTS_FILE = argValue("accounts-file", "");
const BASE_URL = argValue("base-url", DEFAULT_BASE_URL);
const KEEP_CREDENTIALS = argValue("keep-credentials", "") === "true" || process.argv.includes("--keep-credentials");
const DOMAINS = ["example.com", "example.net", "example.org"];

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const heapMb = () => Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
const rssMb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);
const stamp = () => Date.now().toString(36) + randomBytes(3).toString("hex");

function makeAccount() {
  const domain = DOMAINS[Math.floor(Math.random() * DOMAINS.length)];
  return {
    email: `auto${stamp()}@${domain}`,
    password: `Aa1!${randomBytes(9).toString("hex")}`,
  };
}

async function loadAccounts() {
  if (!ACCOUNTS_FILE) {
    return Array.from({ length: ROUNDS }, () => makeAccount());
  }
  const raw = await readFile(ACCOUNTS_FILE, "utf8");
  const parsed = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [email, password] = line.split(/\t|\s{1,}/);
    return { email: (email || "").trim(), password: (password || "").trim() };
  }).filter((entry) => entry.email && entry.password);
  if (!parsed.length) throw new Error(`账号清单为空：${ACCOUNTS_FILE}`);
  return parsed;
}

async function main() {
  const accounts = await loadAccounts();
  await mkdir(CREDENTIALS_DIR, { recursive: true });

  const rounds = [];
  const heapSamples = [];
  let peakHeap = 0;
  let peakRss = 0;
  let rateLimited = false;
  let cleanedCredentials = 0;
  const startedAt = Date.now();
  const sampleEvery = Math.max(1, Math.floor(accounts.length / 20));

  console.log(`[apifuli] ${accounts.length} 轮，间隔 ${INTERVAL_MIN} 分钟，预计 ${(accounts.length * INTERVAL_MIN / 60).toFixed(1)} 小时`);
  console.log(`[apifuli] 密钥文件：${KEYS_FILE}`);
  console.log(`[apifuli] 凭据目录：${CREDENTIALS_DIR}${KEEP_CREDENTIALS ? "（保留）" : "（每轮即删）"}`);

  for (let index = 0; index < accounts.length; index += 1) {
    const { email, password } = accounts[index];
    const round = index + 1;
    const keyName = `zcode-100-${String(round).padStart(4, "0")}-${Date.now()}`;
    const credentialsPath = join(CREDENTIALS_DIR, `apifullkey-batch-${String(round).padStart(4, "0")}-${Date.now()}.json`);
    const roundStart = Date.now();
    let outcome = { round, email, ok: false, keyId: null, verification: null, error: null };

    try {
      const record = await provisionOnce({
        baseUrl: BASE_URL,
        email,
        password,
        keyName,
        keysPath: KEYS_FILE,
        credentialsPath,
        writeCredentials: true,
      });
      outcome = {
        round,
        email,
        ok: true,
        sessionPath: record.sessionPath,
        accountId: record.accountId,
        keyId: record.keyId,
        verification: record.verification,
        models: record.models.length,
      };
    } catch (error) {
      outcome.error = { message: error.message, status: error.status ?? null };
      if (error.status === 429) rateLimited = true;
    }

    // 逐轮清理凭据：即使中途失败也不留存量。
    if (!KEEP_CREDENTIALS) {
      await rm(credentialsPath, { force: true }).catch(() => {});
      cleanedCredentials += 1;
    }

    rounds.push(outcome);
    const heap = heapMb();
    const rss = rssMb();
    peakHeap = Math.max(peakHeap, heap);
    peakRss = Math.max(peakRss, rss);
    if (round % sampleEvery === 0 || round === 1) heapSamples.push({ round, heapMb: heap, rssMb: rss });

    // 实时落盘：中断也不丢已完成轮次。
    await writeFile(REPORT_PATH, `${JSON.stringify({
      schema: "apifuli-register-100/v1",
      generatedAt: new Date().toISOString(),
      baseUrl: BASE_URL,
      requested: accounts.length,
      attempted: rounds.length,
      succeeded: rounds.filter((entry) => entry.ok).length,
      failed: rounds.filter((entry) => !entry.ok).length,
      rateLimited,
      intervalMinutes: INTERVAL_MIN,
      peakHeapMb: peakHeap,
      peakRssMb: peakRss,
      rounds,
    }, null, 2)}\n`, "utf8");

    const status = outcome.ok ? `OK key=${outcome.keyId} 校验=${outcome.verification}` : `失败 ${outcome.error?.message ?? ""}`;
    console.log(`[${String(round).padStart(3, "0")}/${accounts.length}] ${status} 耗时=${((Date.now() - roundStart) / 1000).toFixed(1)}s 堆=${heap}MB`);

    if (rateLimited) {
      console.error(`[apifuli] 第 ${round} 轮遇 429，停止整批，未重试。`);
      break;
    }
    if (index < accounts.length - 1 && INTERVAL_MS > 0) {
      const waitUntil = Date.now() + INTERVAL_MS;
      console.log(`[apifuli] 等待 ${INTERVAL_MIN} 分钟至下一轮…`);
      while (Date.now() < waitUntil) await sleep(Math.min(30_000, waitUntil - Date.now()));
    }
  }

  const durationMs = Date.now() - startedAt;
  if (global.gc) global.gc();
  const heapAfterGc = heapMb();

  const keyLines = (await readFile(KEYS_FILE, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean);
  const leftover = KEEP_CREDENTIALS ? [] : (await readdir(CREDENTIALS_DIR).catch(() => []))
    .filter((file) => file.startsWith("apifullkey-batch-"));

  const succeeded = rounds.filter((entry) => entry.ok);
  const checks = {
    allRoundsCompleted: rounds.length === accounts.length,
    everyRoundProducedKey: succeeded.every((entry) => entry.keyId),
    keyFileHasNoDuplicates: new Set(keyLines).size === keyLines.length,
    noDuplicateKeyIds: new Set(succeeded.map((entry) => entry.keyId)).size === succeeded.length,
    noDuplicateAccounts: new Set(succeeded.map((entry) => entry.accountId)).size === succeeded.length,
    noLeftoverCredentials: leftover.length === 0,
    noHeapGrowth: heapSamples.length ? heapAfterGc - heapSamples[0].heapMb <= 32 : true,
    peakHeapAcceptable: peakHeap <= 256,
    peakRssAcceptable: peakRss <= 512,
  };

  const report = {
    schema: "apifuli-register-100/v1",
    generatedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    requested: accounts.length,
    attempted: rounds.length,
    succeeded: succeeded.length,
    failed: rounds.length - succeeded.length,
    rateLimited,
    intervalMinutes: INTERVAL_MIN,
    durationMs,
    avgRoundMs: rounds.length ? Math.round(durationMs / rounds.length) : 0,
    memory: {
      peakHeapMb: peakHeap,
      peakRssMb: peakRss,
      heapAfterGcMb: heapAfterGc,
      heapAtStartMb: heapSamples[0]?.heapMb ?? null,
      samples: heapSamples,
    },
    keysFile: KEYS_FILE,
    credentialsDir: CREDENTIALS_DIR,
    credentialsCleaned: cleanedCredentials,
    leftoverCredentials: leftover,
    checks,
    passed: Object.values(checks).every(Boolean),
    rounds,
  };

  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({
    attempted: report.attempted,
    succeeded: report.succeeded,
    failed: report.failed,
    rateLimited: report.rateLimited,
    durationMs: report.durationMs,
    memory: { peakHeapMb: peakHeap, peakRssMb: peakRss, heapAfterGcMb: heapAfterGc },
    checks,
    passed: report.passed,
    reportPath: REPORT_PATH,
  }, null, 2));
  if (!report.passed) process.exitCode = 1;
}

await main();
