import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runProvisioningRounds } from "./apifuli-stability-flow.mjs";

const defaultLogDir = resolve(dirname(fileURLToPath(import.meta.url)), "../data/logs");

async function requestJson(url, { method = "GET", token, body, roundId, timeoutMs = 40 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(roundId ? { "x-round-id": roundId } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return text ? JSON.parse(text) : {};
  } catch (error) {
    if (Number.isInteger(error?.status)) throw error;
    if (controller.signal.aborted) {
      throw Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" });
    }
    throw Object.assign(new Error("network request failed"), {
      code: error?.cause?.code === "UND_ERR_SOCKET" ? "ECONNRESET" : error?.cause?.code || "ECONNRESET",
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function runLocalHttpStability({
  count = 100,
  concurrency = 8,
  outputDir = defaultLogDir,
} = {}) {
  await mkdir(outputDir, { recursive: true });
  const recordsPath = join(outputDir, "apifuli-stability-local-records.jsonl");
  const reportPath = join(outputDir, "apifuli-stability-local-report.json");
  await writeFile(recordsPath, "", "utf8");

  const accounts = new Map();
  const accountsByToken = new Map();
  const keys = new Map();
  const faults = new Map([
    ["registerBefore:round-0001", 1],
    ["registerAfter:round-0002", 1],
    ["keyAfter:round-0003", 1],
    ["verify:round-0004", 1],
    ["verifyTimeout:round-0006", 1],
  ]);
  const faultHits = [];
  const stats = {
    requests: 0,
    accountCreates: 0,
    keyCreates: 0,
    registerAttempts: 0,
    loginAttempts: 0,
    activeRequests: 0,
    maxActiveRequests: 0,
  };
  let nextAccountId = 1;
  let nextKeyId = 1;

  const takeFault = (stage, roundId) => {
    const key = `${stage}:${roundId}`;
    if ((faults.get(key) ?? 0) < 1) return false;
    faults.set(key, faults.get(key) - 1);
    faultHits.push(key);
    return true;
  };
  const send = (response, status, body, headers = {}) => {
    if (response.destroyed) return;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
  const readBody = async (request) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    return text ? JSON.parse(text) : {};
  };
  const userFor = (request) => accountsByToken.get(request.headers.authorization?.replace(/^Bearer /, ""));

  const server = createServer(async (request, response) => {
    stats.requests += 1;
    stats.activeRequests += 1;
    stats.maxActiveRequests = Math.max(stats.maxActiveRequests, stats.activeRequests);
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      const roundId = request.headers["x-round-id"];
      if (request.method === "POST" && url.pathname === "/api/v1/auth/register") {
        stats.registerAttempts += 1;
        const { email, password } = await readBody(request);
        if (takeFault("registerBefore", roundId)) return send(response, 429, { message: "rate limited" }, { "retry-after": "0" });
        if (accounts.has(email)) return send(response, 409, { message: "email exists" });
        const account = { id: `acct-${nextAccountId++}`, email, password, token: `token-${nextAccountId}` };
        accounts.set(email, account);
        accountsByToken.set(account.token, account);
        stats.accountCreates += 1;
        if (takeFault("registerAfter", roundId)) return request.socket.destroy();
        return send(response, 200, { data: { access_token: account.token, user: { id: account.id } } });
      }
      if (request.method === "POST" && url.pathname === "/api/v1/auth/login") {
        stats.loginAttempts += 1;
        const { email, password } = await readBody(request);
        const account = accounts.get(email);
        if (!account || account.password !== password) return send(response, 401, { message: "invalid login" });
        return send(response, 200, { data: { access_token: account.token, user: { id: account.id } } });
      }
      if (url.pathname === "/api/v1/keys") {
        const account = userFor(request);
        if (!account) return send(response, 401, { message: "unauthorized" });
        const accountKeys = [...keys.values()].filter((key) => key.accountId === account.id);
        if (request.method === "GET") {
          return send(response, 200, { data: { items: accountKeys.map((key) => ({ id: key.id, name: key.name, key: key.value, group_id: 3 })) } });
        }
        if (request.method === "POST") {
          const { name, group_id: groupId } = await readBody(request);
          if (groupId !== 3) return send(response, 400, { message: "group required" });
          if (accountKeys.some((key) => key.name === name)) return send(response, 409, { message: "duplicate key name" });
          const key = { id: `key-${nextKeyId++}`, accountId: account.id, name, value: `sk-local-${String(nextKeyId).padStart(4, "0")}` };
          keys.set(key.id, key);
          stats.keyCreates += 1;
          if (takeFault("keyAfter", roundId)) return request.socket.destroy();
          return send(response, 200, { data: { id: key.id, name: key.name, key: key.value, group_id: 3 } });
        }
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        const secret = request.headers.authorization?.replace(/^Bearer /, "");
        const key = [...keys.values()].find((entry) => entry.value === secret);
        if (!key) return send(response, 401, { message: "invalid key" });
        if (takeFault("verify", roundId)) return send(response, 503, { message: "temporary upstream error" });
        if (takeFault("verifyTimeout", roundId)) await sleep(100);
        return send(response, 200, { data: [{ id: "gpt-6-sol", object: "model" }] });
      }
      return send(response, 404, { message: "not found" });
    } catch (error) {
      return send(response, 500, { message: error.message });
    } finally {
      stats.activeRequests -= 1;
    }
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const persisted = new Map();
  let writeQueue = Promise.resolve();
  let persistFaultPending = true;

  const flow = {
    async ensureAccount({ roundId }) {
      const email = `${roundId}@example.invalid`;
      const password = `test-password-${roundId}`;
      try {
        const result = await requestJson(`${baseUrl}/api/v1/auth/register`, {
          method: "POST", roundId, body: { email, password },
        });
        return { id: result.data.user.id, token: result.data.access_token };
      } catch (error) {
        if (error.status !== 409) throw error;
        const result = await requestJson(`${baseUrl}/api/v1/auth/login`, {
          method: "POST", roundId, body: { email, password },
        });
        return { id: result.data.user.id, token: result.data.access_token };
      }
    },
    async findKey({ accountId, keyName, roundId }) {
      const account = [...accounts.values()].find((entry) => entry.id === accountId);
      const result = await requestJson(`${baseUrl}/api/v1/keys`, { token: account.token, roundId });
      const key = result.data.items.find((entry) => entry.name === keyName);
      return key ? { id: key.id, value: key.key } : null;
    },
    async createKey({ accountId, keyName, roundId }) {
      const account = [...accounts.values()].find((entry) => entry.id === accountId);
      const result = await requestJson(`${baseUrl}/api/v1/keys`, {
        method: "POST", token: account.token, roundId, body: { name: keyName, group_id: 3 },
      });
      return { id: result.data.id, value: result.data.key };
    },
    async verifyKey({ key, roundId }) {
      const result = await requestJson(`${baseUrl}/v1/models`, { token: key.value, roundId });
      assert.equal(result.data[0]?.id, "gpt-6-sol");
    },
    async persist({ roundId, accountId, keyName, key }) {
      const record = { roundId, accountId, keyName, keyId: key.id, key: key.value };
      const existing = persisted.get(roundId);
      if (existing) {
        assert.deepEqual(existing, record, "persistence retry changed a completed round");
        return;
      }
      writeQueue = writeQueue.then(() => appendFile(recordsPath, `${JSON.stringify(record)}\n`, "utf8"));
      await writeQueue;
      persisted.set(roundId, record);
      if (roundId === "round-0005" && persistFaultPending) {
        persistFaultPending = false;
        faultHits.push("persistAfter:round-0005");
        throw Object.assign(new Error("persist acknowledgement lost"), { code: "EPIPE" });
      }
    },
  };

  const startedAt = Date.now();
  let results;
  let records;
  let summary;
  try {
    results = await runProvisioningRounds({ count, concurrency, maxRetries: 2, flow });
    await writeQueue;
    records = (await readFile(recordsPath, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const successful = results.filter((result) => result.status === "ok");
    const checks = {
      allRoundsSucceeded: successful.length === count,
      uniqueAccounts: new Set(successful.map((result) => result.accountId)).size === count,
      uniqueKeys: new Set(successful.map((result) => result.keyId)).size === count,
      uniquePersistedRounds: new Set(records.map((record) => record.roundId)).size === count,
      noDuplicateAccountCreation: stats.accountCreates === count,
      noDuplicateKeyCreation: stats.keyCreates === count,
      responseLossRecoveredByLogin: stats.loginAttempts === (count >= 2 ? 1 : 0),
      allFaultsInjected: faultHits.length === [...faults.keys()].filter((key) => {
        const round = Number(key.match(/round-(\d+)$/)?.[1]);
        return round <= count;
      }).length + (count >= 5 ? 1 : 0),
    };
    summary = {
      schema: "apifuli-local-stability/v1",
      generatedAt: new Date().toISOString(),
      mode: "local-http-mock",
      externalAccountsCreated: 0,
      externalKeysCreated: 0,
      requestedRounds: count,
      succeeded: successful.length,
      failed: count - successful.length,
      concurrency,
      durationMs: Date.now() - startedAt,
      stats,
      faultHits,
      retries: {
        account429: results[0]?.retries.account ?? 0,
        lostRegisterResponse: results[1]?.retries.account ?? 0,
        lostKeyResponse: results[2]?.retries.key ?? 0,
        verify503: results[3]?.retries.verify ?? 0,
        lostPersistAck: results[4]?.retries.persist ?? 0,
        verifyTimeout: results[5]?.retries.verify ?? 0,
      },
      checks,
      passed: Object.values(checks).every(Boolean),
      recordsPath,
      failures: results.filter((result) => result.status !== "ok"),
    };
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  await writeFile(reportPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return { summary, results, records };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const valueOf = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const { summary } = await runLocalHttpStability({
    count: Number(valueOf("--count") || 100),
    concurrency: Number(valueOf("--concurrency") || 8),
    ...(valueOf("--output-dir") ? { outputDir: resolve(valueOf("--output-dir")) } : {}),
  });
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.passed) process.exitCode = 1;
}
