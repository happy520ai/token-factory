import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { FreeLeakCheck, type FreeLeakSource } from "../src/free-leak-check.js";
import { LeakCheckError } from "../src/leak-check.js";

/**
 * FreeLeakCheck unit tests. No real network access: every lookup goes through
 * an injected fake fetch. The fake records the exact URL and init so tests can
 * verify that only fixed https hosts are contacted, that LeakCheck only ever
 * receives sha256(lowercase(email)).slice(0, 24) (never the raw email), that
 * XposedOrNot receives the percent-encoded email, and that requests always use
 * GET with redirect: "error" and credentials: "omit".
 */

interface RecordedCall { url: string; init: RequestInit }
interface FakeReply { status: number; headers?: Record<string, string>; body: string }
interface QueryOutcome {
  queryMasked: string;
  checkedAt: string;
  complete: boolean;
  matched: boolean | null;
  sources: FreeLeakSource[];
  disclaimer: string;
}

function forbiddenFetch(): typeof fetch {
  return (() => { throw new Error("network access is forbidden in this test"); }) as typeof fetch;
}

function fetchRecorder(handler: (call: RecordedCall) => FakeReply | Promise<FakeReply>) {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: RecordedCall = { url: String(input), init: (init ?? {}) as RequestInit };
    calls.push(call);
    const reply = await handler(call);
    return new Response(reply.body, { status: reply.status, headers: reply.headers });
  };
  return { calls, fetchImpl };
}

function jsonReply(status: number, body: unknown, contentType = "application/json"): FakeReply {
  return { status, headers: { "content-type": contentType }, body: JSON.stringify(body) };
}

function leakCheckReply(found: number, sources: unknown[]): FakeReply {
  return jsonReply(200, { success: true, found, sources });
}

const EMAIL = "Mixed.Case+Tag@Example.COM";
const EMAIL_HASH = createHash("sha256").update(EMAIL.toLowerCase()).digest("hex").slice(0, 24);
const BASE_TIME = 1_700_000_000_000;

async function rejectsLeakCheck(promise: Promise<unknown>, statusCode: number, message: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof LeakCheckError, `expected LeakCheckError, got ${String(error)}`);
    assert.equal(error.statusCode, statusCode);
    assert.equal(error.message, message);
    return true;
  });
}

function expectErrorSource(source: FreeLeakSource, provider: string, message: string) {
  assert.equal(source.provider, provider);
  assert.equal(source.state, "error");
  assert.equal(source.message, message);
  assert.deepEqual(source.breaches, []);
}

test("status lists both providers plus HIBP passwords, defaults XON on, honors explicit disablement, and never fetches", () => {
  const fetchImpl = forbiddenFetch();
  const defaults = new FreeLeakCheck({ fetchImpl }).status();
  const personal = new FreeLeakCheck({ fetchImpl, xonPersonalUse: true }).status();
  const explicitOff = new FreeLeakCheck({ fetchImpl, xonPersonalUse: false }).status();
  for (const status of [defaults, personal, explicitOff]) {
    assert.equal(status.password.id, "hibp-passwords");
    assert.equal(status.password.enabled, true);
    assert.equal(status.password.requiresKey, false);
    assert.match(status.password.documentation, /^https:\/\//);
    assert.ok(status.password.disclosure.length > 0);
    assert.equal(status.queriesPerMinute, 10);
    for (const provider of status.providers) {
      assert.equal(provider.free, true);
      assert.equal(provider.requiresKey, false);
      assert.match(provider.documentation, /^https:\/\//);
      assert.ok(provider.disclosure.length > 0);
    }
  }
  assert.deepEqual(defaults.providers.map((provider) => [provider.id, provider.enabled]), [["xposedornot", true], ["leakcheck", true]]);
  assert.deepEqual(personal.providers.map((provider) => [provider.id, provider.enabled]), [["xposedornot", true], ["leakcheck", true]]);
  assert.deepEqual(explicitOff.providers.map((provider) => [provider.id, provider.enabled]), [["xposedornot", false], ["leakcheck", true]]);
});

test("query accepts email only, validates the provider list strictly, and rejects before any network call", async () => {
  const recorder = fetchRecorder(() => { throw new Error("must not be reached"); });
  const tool = new FreeLeakCheck({ fetchImpl: recorder.fetchImpl, now: () => BASE_TIME });
  for (const value of ["13800138000", "12345678901234567x", "123456"]) {
    await rejectsLeakCheck(tool.query(value, ["leakcheck"]), 400, "免费在线源仅支持邮箱；手机号、证件号和 QQ 不会发送到第三方");
  }
  // 42/null fail detectLeakCheckQuery's string check; "" passes it but matches
  // no pattern, so both surface the shared detector errors before the gate.
  for (const value of [42, null]) {
    await rejectsLeakCheck(tool.query(value, ["leakcheck"]), 400, "请输入单个手机号、邮箱、身份证号或 QQ 号（最长 254 字符）");
  }
  await rejectsLeakCheck(tool.query("", ["leakcheck"]), 400, "请输入有效的手机号、邮箱、身份证号或 QQ 号；不支持姓名、模糊搜索或批量查询");
  const invalid: unknown[] = [[], ["unknown"], ["leakcheck", "leakcheck"], ["xposedornot", "xposedornot"], "leakcheck", ["leakcheck", "nope"], null];
  for (const providers of invalid) {
    await rejectsLeakCheck(tool.query(EMAIL, providers), 400, "请选择一个或多个不重复的可用免费邮箱源");
  }
  assert.deepEqual(recorder.calls, []);
});

test("explicitly disabled XON is rejected without contacting any provider", async () => {
  const recorder = fetchRecorder(() => { throw new Error("must not be reached"); });
  const tool = new FreeLeakCheck({ fetchImpl: recorder.fetchImpl, xonPersonalUse: false });
  await rejectsLeakCheck(tool.query(EMAIL, ["xposedornot"]), 400, "请选择一个或多个不重复的可用免费邮箱源");
  await rejectsLeakCheck(tool.query(EMAIL, ["leakcheck", "xposedornot"]), 400, "请选择一个或多个不重复的可用免费邮箱源");
  assert.deepEqual(recorder.calls, []);
});

test("requests hit only the fixed https hosts: LeakCheck gets the 24-char lowercase hash, XON gets the percent-encoded email, all GET with redirect error and credentials omit", async () => {
  const recorder = fetchRecorder((call) => {
    if (call.url.includes("api.xposedornot.com")) return jsonReply(200, { breaches: [["Adobe"]] });
    return leakCheckReply(1, [{ name: "Adobe", date: "2020-01-15" }]);
  });
  const tool = new FreeLeakCheck({ fetchImpl: recorder.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const result = await tool.query(EMAIL, ["xposedornot", "leakcheck"]) as QueryOutcome;

  assert.equal(recorder.calls.length, 2);
  const xon = recorder.calls.find((call) => call.url.includes("api.xposedornot.com"));
  const leakcheck = recorder.calls.find((call) => call.url.includes("leakcheck.io"));
  assert.ok(xon && leakcheck);
  assert.equal(xon.url, `https://api.xposedornot.com/v1/check-email/${encodeURIComponent(EMAIL)}`);
  assert.equal(new URL(leakcheck.url).origin + new URL(leakcheck.url).pathname, "https://leakcheck.io/api/public");
  assert.equal(new URL(leakcheck.url).searchParams.get("check"), EMAIL_HASH);
  assert.equal(leakcheck.url.includes(EMAIL), false);
  assert.equal(leakcheck.url.includes("@"), false);
  assert.equal(leakcheck.url.includes(EMAIL.slice(0, 5)), false);
  for (const call of [xon, leakcheck]) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.init.credentials, "omit");
    assert.equal(call.init.cache, "no-store");
    const headers = call.init.headers as Record<string, string>;
    assert.equal(headers.accept, "application/json");
    assert.ok(headers["user-agent"].includes("Coding-Hub"));
  }

  assert.equal(result.queryMasked, "Mi***@Example.COM");
  assert.equal(new Date(result.checkedAt).toISOString(), new Date(BASE_TIME).toISOString());
  assert.ok(result.disclaimer.length > 0);
  assert.equal(result.complete, true);
  assert.equal(result.matched, true);
  assert.deepEqual(result.sources.map((source) => [source.provider, source.state]), [["xposedornot", "matched"], ["leakcheck", "matched"]]);
  assert.deepEqual(result.sources[1].breaches, [{ name: "Adobe", date: "2020-01-15" }]);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(EMAIL), false);
  assert.equal(serialized.includes("Mixed.Case+Tag"), false);
});

test("XON 404 is not-found only with the documented body, duplicate breach names are deduped, and malformed XON shapes become error sources", async () => {
  const notFound = fetchRecorder(() => jsonReply(404, { Error: "Not found" }));
  const notFoundTool = new FreeLeakCheck({ fetchImpl: notFound.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const notFoundResult = await notFoundTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  assert.equal(notFoundResult.sources[0].state, "not-found");
  assert.equal(notFoundResult.sources[0].message, "当前服务未发现记录；不代表安全");
  assert.deepEqual(notFoundResult.sources[0].breaches, []);
  assert.equal(notFoundResult.complete, true);
  assert.equal(notFoundResult.matched, false);

  // A 404 that is not the documented { Error: "Not found" } shape must never
  // be reported as a miss: unparseable and unexpected bodies are errors.
  const notFoundBadJson = fetchRecorder(() => ({ status: 404, headers: { "content-type": "application/json" }, body: "{broken" }));
  const notFoundBadJsonTool = new FreeLeakCheck({ fetchImpl: notFoundBadJson.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const notFoundBadJsonResult = await notFoundBadJsonTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  expectErrorSource(notFoundBadJsonResult.sources[0], "xposedornot", "数据源返回无效 JSON，未完成查询");
  assert.equal(notFoundBadJsonResult.complete, false);
  assert.equal(notFoundBadJsonResult.matched, null);

  const notFoundOtherBody = fetchRecorder(() => jsonReply(404, { Error: "nope" }));
  const notFoundOtherBodyTool = new FreeLeakCheck({ fetchImpl: notFoundOtherBody.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const notFoundOtherBodyResult = await notFoundOtherBodyTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  expectErrorSource(notFoundOtherBodyResult.sources[0], "xposedornot", "XposedOrNot 响应异常或服务不可用，未完成查询");
  assert.equal(notFoundOtherBodyResult.complete, false);
  assert.equal(notFoundOtherBodyResult.matched, null);

  const matched = fetchRecorder(() => jsonReply(200, { breaches: [["SiteA", "SiteB", "SiteA"]] }));
  const matchedTool = new FreeLeakCheck({ fetchImpl: matched.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const matchedResult = await matchedTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  assert.equal(matchedResult.sources[0].state, "matched");
  assert.deepEqual(matchedResult.sources[0].breaches, [{ name: "SiteA" }, { name: "SiteB" }]);

  const badShape = fetchRecorder(() => jsonReply(200, { breaches: "not-a-list" }));
  const badShapeTool = new FreeLeakCheck({ fetchImpl: badShape.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const badShapeResult = await badShapeTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  expectErrorSource(badShapeResult.sources[0], "xposedornot", "XposedOrNot 响应异常或服务不可用，未完成查询");
  assert.equal(badShapeResult.matched, null);

  const badName = fetchRecorder(() => jsonReply(200, { breaches: [["Valid", "someone@example.invalid"]] }));
  const badNameTool = new FreeLeakCheck({ fetchImpl: badName.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const badNameResult = await badNameTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  expectErrorSource(badNameResult.sources[0], "xposedornot", "XposedOrNot 响应格式异常，未完成查询");

  const excess = fetchRecorder(() => jsonReply(200, { breaches: [Array.from({ length: 257 }, (_, index) => `S${index}`)] }));
  const excessTool = new FreeLeakCheck({ fetchImpl: excess.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const excessResult = await excessTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  expectErrorSource(excessResult.sources[0], "xposedornot", "XposedOrNot 响应格式异常，未完成查询");
});

test("matched is true when any source matches, false only when complete with none, null when a failure leaves no matches", async () => {
  const partial = fetchRecorder((call) => {
    if (call.url.includes("api.xposedornot.com")) return jsonReply(200, { breaches: [["Adobe"]] });
    return { status: 500, headers: { "content-type": "application/json" }, body: "RAW-UPSTREAM-BODY-MARKER" };
  });
  const partialTool = new FreeLeakCheck({ fetchImpl: partial.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const partialResult = await partialTool.query(EMAIL, ["xposedornot", "leakcheck"]) as QueryOutcome;
  assert.equal(partialResult.matched, true);
  assert.equal(partialResult.complete, false);

  const clean = fetchRecorder((call) => {
    if (call.url.includes("api.xposedornot.com")) return jsonReply(404, { Error: "Not found" });
    return leakCheckReply(0, []);
  });
  const cleanTool = new FreeLeakCheck({ fetchImpl: clean.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const cleanResult = await cleanTool.query(EMAIL, ["xposedornot", "leakcheck"]) as QueryOutcome;
  assert.equal(cleanResult.matched, false);
  assert.equal(cleanResult.complete, true);

  const failed = fetchRecorder((call) => {
    if (call.url.includes("api.xposedornot.com")) return { status: 500, headers: { "content-type": "application/json" }, body: "down" };
    return leakCheckReply(0, []);
  });
  const failedTool = new FreeLeakCheck({ fetchImpl: failed.fetchImpl, now: () => BASE_TIME, xonPersonalUse: true });
  const failedResult = await failedTool.query(EMAIL, ["xposedornot", "leakcheck"]) as QueryOutcome;
  assert.equal(failedResult.matched, null);
  assert.equal(failedResult.complete, false);
  assert.equal(JSON.stringify(failedResult).includes("RAW-UPSTREAM-BODY-MARKER"), false);
});

test("LeakCheck breach dates accept the documented YYYY-MM form as well as YYYY-MM-DD", async () => {
  let t = BASE_TIME;
  const month = fetchRecorder(() => leakCheckReply(1, [{ name: "LinkedIn", date: "2012-05" }]));
  const monthTool = new FreeLeakCheck({ fetchImpl: month.fetchImpl, now: () => t });
  const monthResult = await monthTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.equal(monthResult.matched, true);
  assert.deepEqual(monthResult.sources[0].breaches, [{ name: "LinkedIn", date: "2012-05" }]);

  t += 1200;
  const day = fetchRecorder(() => leakCheckReply(1, [{ name: "Dropbox", date: "2015-10-21" }]));
  const dayTool = new FreeLeakCheck({ fetchImpl: day.fetchImpl, now: () => t });
  const dayResult = await dayTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.deepEqual(dayResult.sources[0].breaches, [{ name: "Dropbox", date: "2015-10-21" }]);
});

test("LeakCheck found/success consistency is enforced and non-string dates are dropped without failing the lookup", async () => {
  let t = BASE_TIME;
  // Consistency is enforced one-way: found==0 must coincide with an empty
  // sources list. found>0 alongside sources is accepted even when the counts
  // differ; the API does not document found === sources.length.
  const foundZeroWithSources = fetchRecorder(() => jsonReply(200, { success: true, found: 0, sources: [{ name: "A" }] }));
  const foundZeroTool = new FreeLeakCheck({ fetchImpl: foundZeroWithSources.fetchImpl, now: () => t });
  const foundZeroResult = await foundZeroTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(foundZeroResult.sources[0], "leakcheck", "LeakCheck Public 结果不完整，未完成查询");
  assert.equal(foundZeroResult.complete, false);
  assert.equal(foundZeroResult.matched, null);

  t += 1200;
  const foundPositiveNoSources = fetchRecorder(() => jsonReply(200, { success: true, found: 2, sources: [] }));
  const foundPositiveTool = new FreeLeakCheck({ fetchImpl: foundPositiveNoSources.fetchImpl, now: () => t });
  const foundPositiveResult = await foundPositiveTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(foundPositiveResult.sources[0], "leakcheck", "LeakCheck Public 结果不完整，未完成查询");
  assert.equal(foundPositiveResult.complete, false);
  assert.equal(foundPositiveResult.matched, null);

  t += 1200;
  const unequalCounts = fetchRecorder(() => jsonReply(200, { success: true, found: 3, sources: [{ name: "A" }] }));
  const unequalTool = new FreeLeakCheck({ fetchImpl: unequalCounts.fetchImpl, now: () => t });
  const unequalResult = await unequalTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.equal(unequalResult.complete, true);
  assert.equal(unequalResult.matched, true);
  assert.deepEqual(unequalResult.sources[0].breaches, [{ name: "A" }]);

  t += 1200;
  const successFalse = fetchRecorder(() => jsonReply(200, { success: false, found: 0, sources: [] }));
  const successFalseTool = new FreeLeakCheck({ fetchImpl: successFalse.fetchImpl, now: () => t });
  const successFalseResult = await successFalseTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(successFalseResult.sources[0], "leakcheck", "LeakCheck Public 响应异常或服务不可用，未完成查询");

  t += 1200;
  const badName = fetchRecorder(() => leakCheckReply(1, [{ name: "contains@email" }]));
  const badNameTool = new FreeLeakCheck({ fetchImpl: badName.fetchImpl, now: () => t });
  const badNameResult = await badNameTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(badNameResult.sources[0], "leakcheck", "LeakCheck Public 响应格式异常，未完成查询");

  t += 1200;
  const numericDate = fetchRecorder(() => leakCheckReply(1, [{ name: "NoDate", date: 2012 }]));
  const numericDateTool = new FreeLeakCheck({ fetchImpl: numericDate.fetchImpl, now: () => t });
  const numericDateResult = await numericDateTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.deepEqual(numericDateResult.sources[0].breaches, [{ name: "NoDate" }]);
});

test("parser and transport failures become error sources with fixed messages and never leak upstream bodies, URLs, emails, or raw bytes", async () => {
  let t = BASE_TIME;
  const step = () => { t += 1200; };
  const cases: Array<[string, FakeReply, string]> = [
    ["invalid json", { status: 200, headers: { "content-type": "application/json" }, body: "{broken" }, "数据源返回无效 JSON，未完成查询"],
    ["http 500", { status: 500, headers: { "content-type": "application/json" }, body: "UPSTREAM-DUMP-xyz" }, "数据源暂不可用（HTTP 500），未完成查询"],
    ["rate limited", { status: 429, headers: { "content-type": "application/json" }, body: "slow down" }, "免费源限流，请稍后重试；未完成查询"],
    ["wrong content type", jsonReply(200, { success: true, found: 0, sources: [] }, "text/html"), "数据源响应类型异常，未完成查询"],
    ["oversized body", { status: 200, headers: { "content-type": "application/json" }, body: "x".repeat(1024 * 1024 + 1) }, "数据源响应超过大小上限，未完成查询"],
  ];
  for (const [label, reply, message] of cases) {
    const recorder = fetchRecorder(() => reply);
    const tool = new FreeLeakCheck({ fetchImpl: recorder.fetchImpl, now: () => t });
    const result = await tool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
    expectErrorSource(result.sources[0], "leakcheck", message);
    assert.equal(result.matched, null);
    assert.equal(result.complete, false);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes("leakcheck.io"), false);
    assert.equal(serialized.includes(EMAIL), false);
    assert.equal(serialized.includes("UPSTREAM-DUMP-xyz"), false);
    assert.equal(serialized.includes("x".repeat(64)), false);
    step();
  }

  const network = fetchRecorder(() => { throw new Error("ECONNRESET raw detail"); });
  const networkTool = new FreeLeakCheck({ fetchImpl: network.fetchImpl, now: () => t });
  const networkResult = await networkTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(networkResult.sources[0], "leakcheck", "无法连接免费数据源，未完成查询");
  assert.equal(JSON.stringify(networkResult).includes("ECONNRESET"), false);
  step();

  const abortAware: typeof fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      const error = new Error("This operation was aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
  const timeoutTool = new FreeLeakCheck({ fetchImpl: abortAware, now: () => t, timeoutMs: 40 });
  const timeoutResult = await timeoutTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(timeoutResult.sources[0], "leakcheck", "在线查询超时或已停止，未完成查询");
  assert.equal(timeoutResult.sources[0].provider === "leakcheck" && timeoutResult.complete, false);

  step();
  const xonBadJson = fetchRecorder(() => ({ status: 200, headers: { "content-type": "application/json" }, body: "{broken" }));
  const xonBadJsonTool = new FreeLeakCheck({ fetchImpl: xonBadJson.fetchImpl, now: () => t, xonPersonalUse: true });
  const xonBadJsonResult = await xonBadJsonTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  expectErrorSource(xonBadJsonResult.sources[0], "xposedornot", "数据源返回无效 JSON，未完成查询");
});

test("password check accepts only a 5-character uppercase hex prefix, sends Add-Padding true, and returns the uppercased suffix table", async () => {
  const rejects = fetchRecorder(() => { throw new Error("must not be reached"); });
  const rejectsTool = new FreeLeakCheck({ fetchImpl: rejects.fetchImpl, now: () => BASE_TIME });
  const badInputs: unknown[] = [
    "abcde", "ABCDG", "ABCD", "ABCDEF", "356A192B7913B04C54574D18C28D46E6395428AB", "ABCDE ", "password", "", 12345, null, undefined,
  ];
  for (const prefix of badInputs) {
    await rejectsLeakCheck(rejectsTool.password(prefix), 400, "密码检查仅接受浏览器生成的 5 位大写 SHA-1 前缀；不要提交密码或完整哈希");
  }
  assert.deepEqual(rejects.calls, []);

  const happy = fetchRecorder(() => ({
    status: 200,
    headers: { "content-type": "text/plain" },
    // Third line documents current behavior: a duplicated suffix (different
    // count) is passed through verbatim rather than deduped or rejected.
    // Reported to the implementer; HIBP itself never returns duplicates.
    body: `${"a".repeat(35)}:5\r\n${"b".repeat(35)}:1\r\n${"a".repeat(35)}:2`,
  }));
  const happyTool = new FreeLeakCheck({ fetchImpl: happy.fetchImpl, now: () => BASE_TIME });
  const result = await happyTool.password("E38AD");
  assert.deepEqual(happy.calls, [{ url: "https://api.pwnedpasswords.com/range/E38AD", init: happy.calls[0].init }]);
  assert.equal(happy.calls[0].init.method, "GET");
  assert.equal(happy.calls[0].init.redirect, "error");
  assert.equal(happy.calls[0].init.credentials, "omit");
  const headers = happy.calls[0].init.headers as Record<string, string>;
  assert.equal(headers.accept, "text/plain");
  assert.equal(headers["Add-Padding"], "true");
  assert.equal((result as { provider: string }).provider, "hibp-passwords");
  assert.equal((result as { range: string }).range, `${"A".repeat(35)}:5\n${"B".repeat(35)}:1\n${"A".repeat(35)}:2`);

  const unavailable = fetchRecorder(() => ({ status: 404, headers: { "content-type": "text/plain" }, body: "MISSING" }));
  const unavailableTool = new FreeLeakCheck({ fetchImpl: unavailable.fetchImpl, now: () => BASE_TIME });
  await rejectsLeakCheck(unavailableTool.password("E38AD"), 502, "密码数据源暂不可用，不能据此判断密码安全");

  // HIBP range responses are text/plain; an application/json body must fail
  // the content-type gate as 502 instead of being parsed as suffix lines.
  const jsonBody = fetchRecorder(() => jsonReply(200, { suffixes: [] }));
  const jsonBodyTool = new FreeLeakCheck({ fetchImpl: jsonBody.fetchImpl, now: () => BASE_TIME });
  await rejectsLeakCheck(jsonBodyTool.password("E38AD"), 502, "数据源响应类型异常，未完成查询");

  const malformed = fetchRecorder(() => ({ status: 200, headers: { "content-type": "text/plain" }, body: "short:1\nzzzzz" }));
  const malformedTool = new FreeLeakCheck({ fetchImpl: malformed.fetchImpl, now: () => BASE_TIME });
  await rejectsLeakCheck(malformedTool.password("E38AD"), 502, "密码数据源响应格式异常，不能据此判断密码安全");

  const empty = fetchRecorder(() => ({ status: 200, headers: { "content-type": "text/plain" }, body: "  \n" }));
  const emptyTool = new FreeLeakCheck({ fetchImpl: empty.fetchImpl, now: () => BASE_TIME });
  await rejectsLeakCheck(emptyTool.password("E38AD"), 502, "密码数据源响应格式异常，不能据此判断密码安全");
});

test("each provider is limited to one start per 1.1 seconds with independent buckets; query surfaces the limit as an error source, password throws 429", async () => {
  let t = BASE_TIME;
  const password = fetchRecorder(() => ({ status: 200, headers: { "content-type": "text/plain" }, body: `${"a".repeat(35)}:1` }));
  const passwordTool = new FreeLeakCheck({ fetchImpl: password.fetchImpl, now: () => t });
  await passwordTool.password("AAAAA");
  await rejectsLeakCheck(passwordTool.password("BBBBB"), 429, "本机对该免费源每秒最多查询一次，请稍后重试");
  assert.equal(password.calls.length, 1);
  t += 1100;
  await passwordTool.password("CCCCC");
  assert.equal(password.calls.length, 2);

  const query = fetchRecorder(() => leakCheckReply(0, []));
  const queryTool = new FreeLeakCheck({ fetchImpl: query.fetchImpl, now: () => t });
  const first = await queryTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.equal(first.sources[0].state, "not-found");
  const second = await queryTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(second.sources[0], "leakcheck", "本机对该免费源每秒最多查询一次，请稍后重试");
  assert.equal(second.matched, null);
  assert.equal(query.calls.length, 1);
  t += 1200;
  const third = await queryTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.equal(third.sources[0].state, "not-found");
  assert.equal(query.calls.length, 2);

  const mixed = fetchRecorder((call) => {
    if (call.url.includes("api.xposedornot.com")) return jsonReply(200, { breaches: [["X"]] });
    return leakCheckReply(0, []);
  });
  const mixedTool = new FreeLeakCheck({ fetchImpl: mixed.fetchImpl, now: () => t, xonPersonalUse: true });
  await mixedTool.query(EMAIL, ["xposedornot"]);
  const independent = await mixedTool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  assert.equal(independent.sources[0].state, "not-found");
  assert.equal(mixed.calls.length, 2);
});

test("close aborts in-flight lookups and rejects all new work with 503", async () => {
  let started: () => void = () => {};
  const gate = new Promise<void>((resolve) => { started = resolve; });
  const hanging: typeof fetch = async (_input, init) => {
    started();
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        reject(error);
      });
    });
  };
  let t = BASE_TIME;
  const tool = new FreeLeakCheck({ fetchImpl: hanging, now: () => t, timeoutMs: 60_000 });
  const inflight = tool.query(EMAIL, ["leakcheck"]) as Promise<QueryOutcome>;
  await gate;
  tool.close();
  const result = await inflight;
  expectErrorSource(result.sources[0], "leakcheck", "在线查询超时或已停止，未完成查询");
  assert.equal(result.matched, null);
  await rejectsLeakCheck(tool.password("ABCDE"), 503, "在线查询已停止");
  const afterClose = await tool.query(EMAIL, ["leakcheck"]) as QueryOutcome;
  expectErrorSource(afterClose.sources[0], "leakcheck", "在线查询已停止");
  assert.equal(afterClose.matched, null);
});

test("XON free-tier budgets: at most 25 lookups per rolling hour and 100 per rolling day without further fetches", async () => {
  const quotaMessage = "XposedOrNot 免费额度已达本机上限（25 次/小时、100 次/天）；服务方按 IP 共享额度，不会自动重试或规避限额";
  const hourly = fetchRecorder(() => jsonReply(200, { breaches: [[]] }));
  let t = BASE_TIME;
  const hourlyTool = new FreeLeakCheck({ fetchImpl: hourly.fetchImpl, now: () => t, xonPersonalUse: true });
  for (let index = 0; index < 25; index += 1) {
    const result = await hourlyTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
    assert.equal(result.sources[0].state, "not-found");
    t += 1200;
  }
  assert.equal(hourly.calls.length, 25);
  const hourlyBlocked = await hourlyTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  assert.equal(hourly.calls.length, 25, "XON hourly budget (25/h) not enforced: a 26th fetch was issued");
  expectErrorSource(hourlyBlocked.sources[0], "xposedornot", quotaMessage);
  assert.equal(hourlyBlocked.complete, false);
  assert.equal(hourlyBlocked.matched, null);

  const daily = fetchRecorder(() => jsonReply(200, { breaches: [[]] }));
  let day = BASE_TIME;
  const dailyTool = new FreeLeakCheck({ fetchImpl: daily.fetchImpl, now: () => day, xonPersonalUse: true });
  // 855 s spacing keeps every request inside the rolling 24 h window (so the
  // daily counter is never pruned) while keeping at most 4 requests inside any
  // rolling hour (so the hourly budget never trips first).
  for (let index = 0; index < 100; index += 1) {
    const result = await dailyTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
    assert.equal(result.sources[0].state, "not-found");
    day += 855_000;
  }
  assert.equal(daily.calls.length, 100);
  const dailyBlocked = await dailyTool.query(EMAIL, ["xposedornot"]) as QueryOutcome;
  assert.equal(daily.calls.length, 100, "XON daily budget (100/day) not enforced: a 101st fetch was issued");
  expectErrorSource(dailyBlocked.sources[0], "xposedornot", quotaMessage);
  assert.equal(dailyBlocked.matched, null);
});
