import assert from "node:assert/strict";
import test from "node:test";
import { engineRequest, runGrowth, runnableTasks } from "./workbuddy-growth.mjs";

const task = (code, patch = {}) => ({ code, status: "accepted", supported: true, ...patch });
const inventory = (tasks) => ({ tasks: { tasks } });
const center = (ids) => ({ extras: { growth: ids.map((id) => ({ id, provider: "workbuddy" })) } });

function fixture(ids, tasksByAccount) {
  const calls = [];
  const waits = [];
  const completed = new Set();
  const request = async (path, body) => {
    calls.push({ path, body });
    if (path === "/api/checkin-center") return center(ids);
    if (path === "/api/accounts") return { accounts: ids.map((id) => ({ id, provider: "workbuddy", enabled: true })) };
    const [, id, action] = path.match(/^\/api\/accounts\/([^/]+)\/growth(\/task)?$/) ?? [];
    assert.ok(id, path);
    const account = decodeURIComponent(id);
    if (action) { completed.add(`${account}:${body.code}`); return { outcome: "done" }; }
    return inventory((tasksByAccount[account] ?? []).map((item) =>
      completed.has(`${account}:${item.code}`) ? { ...item, status: "claimed" } : item));
  };
  return { calls, waits, request, wait: async (ms) => { waits.push(ms); } };
}

test("only unfinished, supported, unlocked and non-manual tasks are runnable", () => {
  assert.deepEqual(runnableTasks([
    task("run"), task("claimed", { status: "claimed" }), task("manual", { unforgeable: true }),
    task("unsupported", { supported: false }), task("locked", { locked: true }),
    task("unknown", { supported: undefined }), task("", {}), task("missing-status", { status: undefined }),
  ]).map((item) => item.code), ["run"]);
});

test("default is read-only and performs no write requests", async () => {
  const f = fixture(["one"], { one: [task("a")] });
  const result = await runGrowth(f);
  assert.equal(result.readOnly, true);
  assert.equal(result.eligible, 1);
  assert.equal(f.calls.some((call) => call.body), false);
});

test("dynamically includes a newly added account, spaces writes, and verifies upstream state", async () => {
  const ids = ["one"];
  const f = fixture(ids, { one: [task("a")], "new/account": [task("b")] });
  ids.push("new/account");
  const result = await runGrowth({ ...f, readOnly: false });
  assert.equal(result.accounts, 2);
  assert.equal(result.completed, 2);
  assert.equal(result.remaining, 0);
  assert.equal(result.failed, 0);
  assert.deepEqual(f.waits, [1500]);
  assert.ok(f.calls.some((call) => call.path.includes("new%2Faccount")));
  assert.equal(f.calls.filter((call) => call.body).length, 2);
  assert.equal(f.calls.filter((call) => call.path.endsWith("/growth")).length, 4);
});

test("duplicate and non-WorkBuddy discovery rows cannot trigger extra writes", async () => {
  const f = fixture(["one"], { one: [task("a")] });
  const request = (path, body) => path === "/api/checkin-center" ? Promise.resolve({ extras: { growth: [
    { id: "one", provider: "workbuddy" }, { id: "one", provider: "workbuddy" },
    { id: "international", provider: "workbuddy-intl" }, { id: "", provider: "workbuddy" },
  ] } }) : f.request(path, body);
  const result = await runGrowth({ ...f, request, readOnly: false });
  assert.equal(result.accounts, 1);
  assert.equal(result.completed, 1);
});

test("429 stops the whole run without replaying the write", async () => {
  const f = fixture(["one", "two"], { one: [task("a"), task("b")], two: [task("c")] });
  let writes = 0;
  const request = async (path, body) => {
    if (body) { writes += 1; throw Object.assign(new Error("limited"), { status: 429 }); }
    return f.request(path, body);
  };
  const result = await runGrowth({ ...f, request, readOnly: false });
  assert.equal(result.rateLimited, true);
  assert.equal(result.failed, 1);
  assert.equal(writes, 1);
  assert.equal(f.calls.some((call) => call.path.includes("/two/")), false);
});

test("one expired account does not prevent the next account from running", async () => {
  const f = fixture(["expired", "good"], { good: [task("a")] });
  const request = async (path, body) => {
    if (path.includes("/expired/")) throw Object.assign(new Error("expired"), { status: 401 });
    return f.request(path, body);
  };
  const result = await runGrowth({ ...f, request, readOnly: false });
  assert.equal(result.failed, 1);
  assert.equal(result.completed, 1);
});

test("missing task/account inventory fails closed rather than claiming success", async () => {
  await assert.rejects(runGrowth({ request: async () => ({}) }), /inventory/);
  const result = await runGrowth({ request: async (path) => path === "/api/checkin-center" ? center(["one"]) :
    path === "/api/accounts" ? { accounts: [{ id: "one", provider: "workbuddy" }] } : {} });
  assert.equal(result.failed, 1);
});

test("a claimed response without a changed upstream task remains visible as unfinished", async () => {
  const result = await runGrowth({ readOnly: false, wait: async () => {}, request: async (path, body) =>
    path === "/api/checkin-center" ? center(["one"]) : path === "/api/accounts" ?
      { accounts: [{ id: "one", provider: "workbuddy" }] } : body ? { outcome: "done" } : inventory([task("a")]) });
  assert.equal(result.completed, 1);
  assert.equal(result.remaining, 1);
});

test("disabled accounts are not executed even when the growth snapshot includes them", async () => {
  const f = fixture(["one", "disabled"], { one: [task("a")], disabled: [task("b")] });
  const request = (path, body) => path === "/api/accounts" ? Promise.resolve({ accounts: [
    { id: "one", provider: "workbuddy", enabled: true },
    { id: "disabled", provider: "workbuddy", enabled: false },
  ] }) : f.request(path, body);
  const result = await runGrowth({ ...f, request, readOnly: false });
  assert.equal(result.accounts, 1);
  assert.equal(result.completed, 1);
  assert.equal(f.calls.some((call) => call.path.includes("/disabled/")), false);
});

test("authentication and rate-limit errors inside HTTP 200 inventories remain failures", async () => {
  const f = fixture(["one", "two"], {});
  const run = (detail) => runGrowth({ ...f, readOnly: false, request: (path, body) =>
    path.endsWith("/growth") ? Promise.resolve({ tasks: { tasks: [], error: detail } }) : f.request(path, body) });
  const auth = await run("登录凭证过期");
  assert.equal(auth.failed, 2);
  assert.equal(auth.needsLogin, 2);
  const limited = await run("429 rate limit");
  assert.equal(limited.failed, 1);
  assert.equal(limited.rateLimited, true);
});

test("HTTP adapter rejects redirects, unwraps envelopes, and never replays failed writes", async () => {
  let calls = 0;
  const ok = engineRequest("test-only-key", async (url, options) => {
    calls += 1;
    assert.equal(new URL(url).hostname, "127.0.0.1");
    assert.equal(options.redirect, "error");
    return { ok: true, json: async () => ({ success: true, data: { value: 7 } }) };
  });
  assert.deepEqual(await ok("/test"), { value: 7 });
  const fail = engineRequest("test-only-key", async () => {
    calls += 1;
    return { ok: false, status: 429 };
  });
  await assert.rejects(fail("/test", { code: "a" }), { status: 429 });
  assert.equal(calls, 2);
});
