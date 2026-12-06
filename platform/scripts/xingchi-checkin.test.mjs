import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./xingchi-checkin.mjs", import.meta.url));

async function fixture(t, handler, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "xingchi-checkin-test-"));
  const configPath = join(directory, "accounts.json");
  const requests = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    requests.push({ path: request.url, method: request.method, at: Date.now() });
    try {
      const result = await handler(request, text ? JSON.parse(text) : {}, configPath, requests);
      response.writeHead(result.status ?? 200, { "content-type": "application/json", ...result.headers });
      response.end(JSON.stringify(result.body ?? {}));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ test_error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(configPath, JSON.stringify({
    site: `http://127.0.0.1:${server.address().port}`,
    accounts: options.accounts ?? [{ name: "test@example.invalid", refresh_token: "old-token" }],
  }));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    configPath, requests,
    run(args = [], env = {}) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script, ...args], {
          env: { ...process.env, XINGCHI_ACCOUNTS: configPath, XINGCHI_CHECKIN_LOG: join(directory, "checkin.log"), XINGCHI_REQUEST_INTERVAL_MS: "0", ...env },
        });
        let output = "";
        child.stdout.on("data", (chunk) => { output += chunk; });
        child.stderr.on("data", (chunk) => { output += chunk; });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, output }));
      });
    },
  };
}

const session = { data: { access_token: "test-access", refresh_token: "new-token" } };

test("rotated token is persisted before querying or claiming", async (t) => {
  const f = await fixture(t, (request, _body, path) => {
    if (request.url.endsWith("/auth/refresh")) return { body: session };
    assert.equal(JSON.parse(readFileSync(path, "utf8")).accounts[0].refresh_token, "new-token");
    if (request.method === "GET") return { body: { data: { claimed_today: false, total_count: 1 } } };
    return { body: { data: { amount: 300 } } };
  });
  const result = await f.run();
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /签到成功 \+300/);
  assert.match(result.output, /processed=1 ok=1 failed=0 pending=0/);
  assert.equal(f.requests.length, 3);
  assert.equal(existsSync(`${f.configPath}.lock`), false);
});

test("HTTP 429 stops all remaining accounts without retrying", async (t) => {
  const f = await fixture(t, () => ({ status: 429, headers: { "retry-after": "60" } }), {
    accounts: [{ name: "one", refresh_token: "one" }, { name: "two", refresh_token: "two" }],
  });
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.equal(f.requests.length, 1);
  assert.match(result.output, /Retry-After: 60/);
  assert.match(result.output, /processed=1 ok=0 failed=1 pending=1/);
});

test("query rate limit still preserves the newly rotated token", async (t) => {
  const f = await fixture(t, (request) => request.url.endsWith("/auth/refresh")
    ? { body: session } : { status: 429 });
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.equal(f.requests.length, 2);
  assert.equal(JSON.parse(readFileSync(f.configPath, "utf8")).accounts[0].refresh_token, "new-token");
});

test("already claimed and status-only runs do not submit a claim", async (t) => {
  const f = await fixture(t, (request) => request.url.endsWith("/auth/refresh")
    ? { body: session } : { body: { data: { claimed_today: true, total_count: 2 } } });
  const result = await f.run();
  assert.equal(result.code, 0, result.output);
  assert.equal(f.requests.length, 2);
  const status = await f.run(["--status"]);
  assert.equal(status.code, 0, status.output);
  assert.equal(f.requests.length, 4);
  assert.match(status.output, /已签=true 累计=2 次/);
});

test("pacing applies between each HTTP request", async (t) => {
  const f = await fixture(t, (request) => request.url.endsWith("/auth/refresh")
    ? { body: session } : { body: { data: { claimed_today: true, total_count: 1 } } });
  const result = await f.run([], { XINGCHI_REQUEST_INTERVAL_MS: "100" });
  assert.equal(result.code, 0, result.output);
  assert.ok(f.requests[1].at - f.requests[0].at >= 80, "request spacing is enforced");
});

test("an active lock prevents refresh token races", async (t) => {
  const f = await fixture(t, () => ({ body: session }));
  writeFileSync(`${f.configPath}.lock`, JSON.stringify({ pid: process.pid }));
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.output, /已有签到任务运行/);
  assert.equal(f.requests.length, 0);
  assert.equal(existsSync(`${f.configPath}.lock`), true);
});

test("an empty configuration makes no requests and releases the lock", async (t) => {
  const f = await fixture(t, () => ({ body: {} }), { accounts: [] });
  const result = await f.run();
  assert.equal(result.code, 0, result.output);
  assert.equal(f.requests.length, 0);
  assert.equal(existsSync(`${f.configPath}.lock`), false);
});

test("site error bodies never leak token text to console or log", async (t) => {
  const f = await fixture(t, () => ({ status: 401, body: { message: "SECRET_REFRESH_TOKEN" } }));
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.output, /刷新失败（HTTP 401）/);
  assert.doesNotMatch(result.output, /SECRET_REFRESH_TOKEN/);
});
