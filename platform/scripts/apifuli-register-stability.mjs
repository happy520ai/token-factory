#!/usr/bin/env node
// apifuli 注册脚本 100 轮稳定性 + 内存压测。
//
// 跑的是生产脚本本体 provisionOnce()（与 apifuli-register-once.mjs 同一份代码），
// 目标站点是本地 apifuli 兼容模拟站，因此不触碰生产站、不创建真实账号。
//
// 故障语义按真实世界建模：
//   register 429/500  → 请求被拒，账号未创建
//   register drop     → 账号已创建，但响应丢失（客户端不知道）
//   key 500           → 密钥未创建
//   key drop          → 密钥已创建，但响应丢失（客户端须靠查表核对找回，不能重复创建）
//   models 503/hang   → 密钥有效，仅验证阶段失败
//
// 重点不变量：任何故障都不得造成重复密钥、重复落盘、串号或内存持续增长。
// 产出：仅一个 JSON 报告；测试产生的凭据与密钥临时文件全部删除。

import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { provisionOnce } from "./apifuli-register-once.mjs";

const argValue = (name, fallback) => {
  const args = process.argv.slice(2);
  const inline = args.find((entry) => entry.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};

const ROUNDS = Number(argValue("rounds", "100"));
const REPORT_PATH = resolve(argValue("report", join(dirname(fileURLToPath(import.meta.url)), "../data/logs/apifuli-register-stability-report.json")));

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function buildMockSite() {
  const accounts = new Map();
  const keys = new Map();
  const faults = [];
  const stats = { register: 0, login: 0, keyCreate: 0, keyList: 0, models: 0 };
  let nextAccountId = 1;
  let nextKeyId = 1;

  const takeFault = (stage) => {
    const fault = faults.find((entry) => entry.stage === stage && !entry.used);
    if (!fault) return null;
    fault.used = true;
    return fault;
  };

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    const url = new URL(request.url, "http://127.0.0.1");
    const send = (status, data, headers = {}) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(data));
    };
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    const account = [...accounts.values()].find((entry) => entry.token === token);

    try {
      if (request.method === "POST" && url.pathname === "/api/v1/auth/register") {
        stats.register += 1;
        const fault = takeFault("register");
        if (fault?.kind === "429") return send(429, { message: "Too many requests" }, { "retry-after": "1" });
        if (fault?.kind === "500") return send(500, { message: "internal error" });
        if (accounts.has(payload.email)) return send(409, { message: "email already registered" });
        const created = {
          id: `acct-${nextAccountId++}`,
          email: payload.email,
          password: payload.password,
          token: `tok-${nextAccountId}`,
          balance: 50,
        };
        accounts.set(payload.email, created);
        if (fault?.kind === "drop") {
          // 账号已创建，响应丢失：客户端会认为失败并留下孤儿账号。
          request.socket.destroy();
          return;
        }
        return send(200, { code: 0, data: { access_token: created.token, refresh_token: `rt-${created.id}`, user: { id: created.id, email: created.email, balance: created.balance } } });
      }

      if (request.method === "POST" && url.pathname === "/api/v1/auth/login") {
        stats.login += 1;
        const found = accounts.get(payload.email);
        if (!found || found.password !== payload.password) return send(401, { message: "invalid email or password" });
        return send(200, { code: 0, data: { access_token: found.token, refresh_token: `rt-${found.id}`, user: { id: found.id, email: found.email, balance: found.balance } } });
      }

      if (url.pathname === "/api/v1/keys") {
        if (!account) return send(401, { message: "unauthorized" });
        if (request.method === "GET") {
          stats.keyList += 1;
          const items = [...keys.values()].filter((entry) => entry.accountId === account.id);
          return send(200, { code: 0, data: { items: items.map((entry) => ({ id: entry.id, name: entry.name, key: entry.key, group_id: entry.groupId })), total: items.length } });
        }
        if (request.method === "POST") {
          stats.keyCreate += 1;
          const fault = takeFault("key");
          if (fault?.kind === "500") return send(500, { message: "internal error" });
          if (payload.group_id !== 3) return send(400, { message: "group required" });
          const duplicate = [...keys.values()].find((entry) => entry.accountId === account.id && entry.name === payload.name);
          if (duplicate) return send(409, { message: "duplicate key name" });
          const created = { id: `key-${nextKeyId++}`, accountId: account.id, name: payload.name, groupId: payload.group_id, key: `sk-mock-${String(nextKeyId).padStart(4, "0")}` };
          keys.set(created.id, created);
          if (fault?.kind === "drop") {
            // 密钥已创建，响应丢失：客户端必须靠查表核对找回，且不得再建一把。
            request.socket.destroy();
            return;
          }
          return send(200, { code: 0, data: { id: created.id, name: created.name, key: created.key, group_id: created.groupId } });
        }
      }

      if (request.method === "GET" && url.pathname === "/v1/models") {
        stats.models += 1;
        const fault = takeFault("models");
        if (fault?.kind === "503") return send(503, { message: "temporary upstream error" });
        if (fault?.kind === "hang") { await sleep(25_000); return; }
        const owned = [...keys.values()].find((entry) => entry.key === token);
        if (!owned) return send(403, { message: "API Key is not assigned to any group" });
        return send(200, { data: [{ id: "gpt-6-sol", object: "model" }, { id: "gpt-6-astra", object: "model" }] });
      }

      return send(404, { message: "not found" });
    } catch (error) {
      return send(500, { message: error.message });
    }
  });

  return { server, accounts, keys, stats, faults, addFault(stage, kind) { faults.push({ stage, kind, used: false }); } };
}

const heapMb = () => Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
const rssMb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);

async function main() {
  const workDir = await mkdtemp(join(tmpdir(), "apifuli-register-stability-"));
  const mock = buildMockSite();
  await new Promise((resolveListen) => mock.server.listen(0, "127.0.0.1", resolveListen));
  const baseUrl = `http://127.0.0.1:${mock.server.address().port}`;

  const keysPath = join(workDir, "apifullkey");
  const credentialsDir = join(workDir, "credentials");
  await writeFile(keysPath, "", "utf8");
  await mkdir(credentialsDir, { recursive: true });

  // 故障序列：落在第 2、4、6、8、10、12 轮，覆盖注册、建密钥、验证三个阶段。
  const faultPlan = new Map([
    [2, ["register", "429"]],
    [4, ["register", "500"]],
    [6, ["register", "drop"]],
    [8, ["key", "500"]],
    [10, ["key", "drop"]],
    [12, ["models", "503"]],
    [14, ["models", "hang"]],
  ]);
  for (const [round, [stage, kind]] of faultPlan) mock.addFault(stage, kind);

  const rounds = [];
  const heapSamples = [];
  const startedAt = Date.now();
  const sampleEvery = Math.max(1, Math.floor(ROUNDS / 20));
  let peakHeap = 0;
  let peakRss = 0;

  for (let index = 0; index < ROUNDS; index += 1) {
    const round = index + 1;
    const email = `round${String(round).padStart(4, "0")}@example.invalid`;
    const password = `Pw-${round}-Aa1!`;
    const keyName = `stability-round-${String(round).padStart(4, "0")}`;
    const credentialsPath = join(credentialsDir, `cred-${round}.json`);
    const planned = faultPlan.get(round);
    let outcome = { round, ok: false, sessionPath: null, keyId: null, key: null, verification: null, error: null };
    try {
      const record = await provisionOnce({
        baseUrl,
        email,
        password,
        keyName,
        keysPath,
        credentialsPath,
        writeCredentials: true,
      });
      outcome = {
        round,
        ok: true,
        sessionPath: record.sessionPath,
        keyId: record.keyId,
        key: record.apiKey,
        verification: record.verification,
        models: record.models.length,
      };
    } catch (error) {
      outcome.error = { message: error.message, status: error.status ?? null };
    }
    rounds.push(outcome);
    const heap = heapMb();
    const rss = rssMb();
    peakHeap = Math.max(peakHeap, heap);
    peakRss = Math.max(peakRss, rss);
    if (round % sampleEvery === 0 || round === 1) heapSamples.push({ round, heapMb: heap, rssMb: rss });
    if (global.gc) global.gc();
  }

  const durationMs = Date.now() - startedAt;
  if (global.gc) global.gc();
  const heapAfterGc = heapMb();

  const keyLines = (await readFile(keysPath, "utf8")).split(/\r?\n/).filter(Boolean);
  const credentialFiles = await readdir(credentialsDir);
  const mockKeys = [...mock.keys.values()];
  const mockAccounts = [...mock.accounts.values()];

  const succeededRounds = rounds.filter((round) => round.ok);
  const failedRounds = rounds.filter((round) => !round.ok);
  const recoveredByLookup = rounds.find((round) => round.round === 10);
  const keyResponseLossRound = mock.keys.filter((entry) => entry.name === "stability-round-0010");

  const checks = {
    allRoundsCompleted: rounds.length === ROUNDS,
    // 注册阶段故障轮必须失败，且不得留下密钥
    registerFaultRoundsFailed: [2, 4, 6].every((round) => failedRounds.some((entry) => entry.round === round)),
    registerFaultRoundsLeftNoKey: [2, 4, 6].every((round) => !mockKeys.some((entry) => entry.name === `stability-round-${String(round).padStart(4, "0")}`)),
    // 密钥响应丢失轮必须靠查表找回，且只建一把
    lostKeyResponseRecovered: recoveredByLookup?.ok === true,
    lostKeyResponseCreatedExactlyOne: keyResponseLossRound.length === 1,
    // 验证阶段故障不影响密钥有效性
    modelsFaultRoundStillHasKey: [12, 14].every((round) => {
      const entry = rounds.find((item) => item.round === round);
      return entry?.ok === true && Boolean(entry.key);
    }),
    verificationFailureRecorded: [12, 14].every((round) => {
      const entry = rounds.find((item) => item.round === round);
      return entry?.verification !== "passed";
    }),
    // 无重复密钥、无串号
    noDuplicateKeyNames: new Set(mockKeys.map((entry) => entry.name)).size === mockKeys.length,
    noDuplicateKeyValues: new Set(mockKeys.map((entry) => entry.key)).size === mockKeys.length,
    keyBelongsToOwnAccount: mockKeys.every((entry) => entry.accountId === mockAccounts.find((account) => account.email === `round${String(Number(entry.name.split("-").pop())).padStart(4, "0")}@example.invalid`)?.id),
    // 落盘一致性
    keyFileLinesMatchCreatedKeys: keyLines.length === mockKeys.length,
    keyFileHasNoDuplicates: new Set(keyLines).size === keyLines.length,
    keyFileMatchesUpstreamKeys: mockKeys.every((entry) => keyLines.includes(entry.key)),
    credentialFileCountMatchesSucceededRounds: credentialFiles.length === succeededRounds.length,
    // 内存
    noHeapGrowth: heapAfterGc - heapSamples[0].heapMb <= 32,
    peakHeapAcceptable: peakHeap <= 256,
    peakRssAcceptable: peakRss <= 512,
  };

  const report = {
    schema: "apifuli-register-stability/v1",
    generatedAt: new Date().toISOString(),
    mode: "local-mock-server",
    productionSiteTouched: false,
    externalAccountsCreated: 0,
    externalKeysCreated: 0,
    rounds: ROUNDS,
    succeeded: succeededRounds.length,
    failed: failedRounds.length,
    durationMs,
    avgRoundMs: Math.round(durationMs / Math.max(1, ROUNDS)),
    upstreamStats: mock.stats,
    memory: {
      peakHeapMb: peakHeap,
      peakRssMb: peakRss,
      heapAfterGcMb: heapAfterGc,
      heapAtStartMb: heapSamples[0].heapMb,
      samples: heapSamples,
    },
    checks,
    passed: Object.values(checks).every(Boolean),
    roundsDetail: rounds.map(({ key, ...rest }) => ({ ...rest, key: key ? `${key.slice(0, 11)}…` : null })),
  };

  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  await rm(workDir, { recursive: true, force: true });
  mock.server.closeAllConnections?.();
  await new Promise((resolveClose) => mock.server.close(resolveClose));

  console.log(JSON.stringify({
    rounds: report.rounds,
    succeeded: report.succeeded,
    failed: report.failed,
    durationMs: report.durationMs,
    avgRoundMs: report.avgRoundMs,
    memory: { peakHeapMb: peakHeap, peakRssMb: peakRss, heapAtStartMb: heapSamples[0].heapMb, heapAfterGcMb: heapAfterGc },
    checks,
    passed: report.passed,
    reportPath: REPORT_PATH,
    tempArtifactsRemoved: true,
  }, null, 2));
  if (!report.passed) process.exitCode = 1;
}

await main();
