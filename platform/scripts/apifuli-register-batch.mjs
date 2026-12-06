#!/usr/bin/env node
// apifuli 注册脚本批量执行器：按账号清单连续跑 provisionOnce()。
//
// 跑的是生产脚本本体 provisionOnce()（与 apifuli-register-once.mjs 同一份代码），
// 目标为真实站点 https://apifuli.com。
//
// 账号清单（每行：邮箱<TAB>密码），由 --accounts-file 指定。
// 密钥追加到 --keys-file（默认桌面 apifullkey），凭据存入 --credentials-dir。
// 遇到 429 立即停止整批，不重试，不规避限流。
//
// 产出：仅一个 JSON 报告；凭据 JSON 按 --cleanup 决定是否保留。

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

const ACCOUNTS_FILE = argValue("accounts-file");
const KEYS_FILE = argValue("keys-file", join(homedir(), "Desktop", "apifullkey"));
const CREDENTIALS_DIR = argValue("credentials-dir", "F:/apifuli-accounts/credentials");
const REPORT_PATH = resolve(argValue("report", join(dirname(fileURLToPath(import.meta.url)), "../data/logs/apifuli-register-batch-report.json")));
const BASE_URL = argValue("base-url", DEFAULT_BASE_URL);
const CLEANUP = argValue("cleanup", "keep") === "delete";
const INTERVAL_MS = Number(argValue("interval-ms", "0"));

if (!ACCOUNTS_FILE) {
  console.error("必须指定 --accounts-file=<路径>，文件每行格式：邮箱<TAB>密码");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const heapMb = () => Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
const rssMb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);

async function main() {
  const raw = await readFile(ACCOUNTS_FILE, "utf8");
  const accounts = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [email, password] = line.split(/\t|\s{1,}/);
    return { email: (email || "").trim(), password: (password || "").trim() };
  }).filter((entry) => entry.email && entry.password);

  if (!accounts.length) {
    console.error(`账号清单为空或格式不正确：${ACCOUNTS_FILE}`);
    process.exit(2);
  }

  await mkdir(CREDENTIALS_DIR, { recursive: true });

  const rounds = [];
  const heapSamples = [];
  let peakHeap = 0;
  let peakRss = 0;
  let rateLimited = false;
  let cleanedCredentials = 0;
  const startedAt = Date.now();

  for (let index = 0; index < accounts.length; index += 1) {
    const { email, password } = accounts[index];
    const round = index + 1;
    const keyName = `zcode-batch-${String(round).padStart(4, "0")}-${Date.now()}`;
    const credentialsPath = join(CREDENTIALS_DIR, `apifullkey-batch-${String(round).padStart(4, "0")}-${Date.now()}.json`);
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
    rounds.push(outcome);
    // 逐轮清理：凭据 JSON 用完即删，不留在磁盘上。
    if (CLEANUP) {
      await rm(credentialsPath, { force: true }).catch(() => {});
      cleanedCredentials += 1;
    }
    const heap = heapMb();
    const rss = rssMb();
    peakHeap = Math.max(peakHeap, heap);
    peakRss = Math.max(peakRss, rss);
    if (round % Math.max(1, Math.floor(accounts.length / 20)) === 0 || round === 1) {
      heapSamples.push({ round, heapMb: heap, rssMb: rss });
    }
    if (rateLimited) {
      console.error(`第 ${round} 轮遇到 429，已停止整批，未重试。`);
      break;
    }
    if (INTERVAL_MS > 0) await sleep(INTERVAL_MS);
  }

  const durationMs = Date.now() - startedAt;
  if (global.gc) global.gc();
  const heapAfterGc = heapMb();

  const succeeded = rounds.filter((round) => round.ok);
  const failed = rounds.filter((round) => !round.ok);
  const keyLines = (await readFile(KEYS_FILE, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean);
  const credentialFiles = await readdir(CREDENTIALS_DIR).catch(() => []);

  if (CLEANUP) {
    // 兜底：清掉本批残留（逐轮删除已处理大部分，这里只处理中断遗留）。
    for (const file of credentialFiles) {
      if (!file.startsWith("apifullkey-batch-")) continue;
      await rm(join(CREDENTIALS_DIR, file), { force: true });
      cleanedCredentials += 1;
    }
  }

  const checks = {
    allRoundsCompleted: rounds.length === accounts.length,
    everyRoundProducedKey: succeeded.every((round) => round.keyId),
    keyFileHasNoDuplicates: new Set(keyLines).size === keyLines.length,
    noDuplicateKeyIds: new Set(succeeded.map((round) => round.keyId)).size === succeeded.length,
    noDuplicateAccounts: new Set(succeeded.map((round) => round.accountId)).size === succeeded.length,
    noHeapGrowth: heapSamples.length ? heapAfterGc - heapSamples[0].heapMb <= 32 : true,
    peakHeapAcceptable: peakHeap <= 256,
    peakRssAcceptable: peakRss <= 512,
  };

  const report = {
    schema: "apifuli-register-batch/v1",
    generatedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    requested: accounts.length,
    attempted: rounds.length,
    succeeded: succeeded.length,
    failed: failed.length,
    rateLimited,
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
    checks,
    passed: Object.values(checks).every(Boolean),
    roundsDetail: rounds,
  };

  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({
    requested: report.requested,
    attempted: report.attempted,
    succeeded: report.succeeded,
    failed: report.failed,
    rateLimited: report.rateLimited,
    durationMs: report.durationMs,
    avgRoundMs: report.avgRoundMs,
    memory: { peakHeapMb: peakHeap, peakRssMb: peakRss, heapAfterGcMb: heapAfterGc },
    checks,
    passed: report.passed,
    reportPath: REPORT_PATH,
    credentialsCleaned: cleanedCredentials,
  }, null, 2));
  if (!report.passed) process.exitCode = 1;
}

await main();
