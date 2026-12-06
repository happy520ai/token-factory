import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  countPasswordSuffixMatches,
  freeLeakCheckQuery,
  freeLeakCheckStatus,
  freeLeakPasswordRange,
  isPasswordPrefixValid,
  sha1HexUpper,
  type FreeLeakPasswordInput,
  type FreeLeakQueryInput,
} from "../src/free-leak-check-api.ts";

interface RecordedCall {
  path: RequestInfo | URL;
  init: RequestInit;
}

function stubFetch(t: TestContext, payload: unknown, status = 200) {
  const calls: RecordedCall[] = [];
  t.mock.method(globalThis, "fetch", async (path: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({ path, init });
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  });
  return calls;
}

const EMAIL_INPUT: FreeLeakQueryInput = {
  q: "synthetic-user@example.com",
  providers: ["leakcheck"],
  authorized: true,
  externalConsent: true,
};
const PASSWORD_INPUT: FreeLeakPasswordInput = { prefix: "ABCDE", authorized: true, externalConsent: true };
const SUFFIX = "A".repeat(35);
const OTHER_SUFFIX = "B".repeat(35);

test("freeLeakCheckStatus：仅请求本地静态状态，same-origin + no-store + JSON 请求头", async (t) => {
  const payload = { providers: [], password: { enabled: true }, queriesPerMinute: 10, message: "合成状态" };
  const calls = stubFetch(t, payload);
  const controller = new AbortController();
  assert.deepEqual(await freeLeakCheckStatus(controller.signal), payload);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.path, "/api/leak-check/online/status");
  assert.equal(call.init.method, undefined);
  assert.equal(call.init.credentials, "same-origin");
  assert.equal(call.init.cache, "no-store");
  assert.equal(new Headers(call.init.headers).get("content-type"), "application/json");
  assert.equal(call.init.signal, controller.signal);
});

test("freeLeakCheckQuery：双重授权、来源与查询仅出现在 POST 白名单 body", async (t) => {
  const payload = { queryMasked: "s***@example.com", complete: true, matched: false, sources: [] };
  const calls = stubFetch(t, payload);
  const controller = new AbortController();
  const input = { ...EMAIL_INPUT, url: "https://invalid.example/", apiKey: "synthetic-extra-field" };
  assert.deepEqual(await freeLeakCheckQuery(input, controller.signal), payload);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.path, "/api/leak-check/online/query");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.cache, "no-store");
  assert.equal(call.init.credentials, "same-origin");
  assert.equal(new Headers(call.init.headers).get("content-type"), "application/json");
  assert.equal(call.init.signal, controller.signal);
  assert.deepEqual(JSON.parse(String(call.init.body)), EMAIL_INPUT);
  assert.equal(String(call.path).includes(EMAIL_INPUT.q), false);
  assert.equal(String(call.path).includes("?"), false);
});

test("在线邮箱与密码：任一授权非 true 均本机拒绝，不调用 fetch", async (t) => {
  const calls = stubFetch(t, {});
  for (const field of ["authorized", "externalConsent"] as const) {
    for (const value of [false, undefined, null, "true", 1]) {
      await assert.rejects(freeLeakCheckQuery({ ...EMAIL_INPUT, [field]: value } as FreeLeakQueryInput), /授权与外部传输同意/);
      await assert.rejects(freeLeakPasswordRange({ ...PASSWORD_INPUT, [field]: value } as FreeLeakPasswordInput), /授权与外部传输同意/);
    }
  }
  assert.equal(calls.length, 0);
});

test("密码请求仅含 5 位前缀，不透传明文、完整哈希、后缀或其他字段", async (t) => {
  const payload = { provider: "hibp-passwords", checkedAt: "2026-11-29T00:00:00Z", range: `${SUFFIX}:7` };
  const calls = stubFetch(t, payload);
  const controller = new AbortController();
  const input = { ...PASSWORD_INPUT, password: "synthetic-password", hash: "F".repeat(40), suffix: SUFFIX };
  assert.deepEqual(await freeLeakPasswordRange(input, controller.signal), payload);
  const call = calls[0]!;
  assert.equal(call.path, "/api/leak-check/online/password");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.signal, controller.signal);
  assert.deepEqual(JSON.parse(String(call.init.body)), PASSWORD_INPUT);
  assert.equal(String(call.path).includes("?"), false);
});

test("非法密码前缀在本机拒绝，完整密码或哈希不会误发", async (t) => {
  const calls = stubFetch(t, {});
  for (const prefix of ["", "abcde", "ABCD", "ABCDEF", "ABCDE\n", " ABCDE", "GHIJK", "F".repeat(40), "synthetic-password"]) {
    assert.equal(isPasswordPrefixValid(prefix), false);
    await assert.rejects(freeLeakPasswordRange({ ...PASSWORD_INPUT, prefix }), /5 位大写十六进制前缀/);
  }
  assert.equal(isPasswordPrefixValid("012AF"), true);
  assert.equal(calls.length, 0);
});

test("在线请求错误：使用结构化错误文本，异常 error 类型回退为 HTTP 状态码", async (t) => {
  for (const payload of [{ error: "查询过于频繁" }, { error: {} }, { error: 123 }, null]) {
    await t.test(JSON.stringify(payload), async (subtest) => {
      stubFetch(subtest, payload, 429);
      await assert.rejects(freeLeakCheckStatus(), { message: typeof payload?.error === "string" ? payload.error : "HTTP 429" });
    });
  }
});

test("成功但非 JSON 或非对象：明确报错，不返回空对象或泄漏解析错误", async (t) => {
  for (const body of ["<html>synthetic-upstream-error@example.com</html>", "", "null", "[]", '"text"', "123"]) {
    await t.test(body || "empty", async (subtest) => {
      subtest.mock.method(globalThis, "fetch", async () => new Response(body, { status: 200 }));
      await assert.rejects(freeLeakCheckStatus(), { message: "在线查询服务响应格式异常，请稍后重试" });
    });
  }
});

test("失败且非 JSON：仅返回 HTTP 状态，不暴露上游响应内容", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("synthetic-upstream-error@example.com", { status: 502 }));
  await assert.rejects(freeLeakCheckStatus(), { message: "HTTP 502" });
});

test("读取响应时取消请求：保留取消语义，不转换为数据源错误", async (t) => {
  const controller = new AbortController();
  const aborted = new DOMException("Synthetic request aborted", "AbortError");
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    status: 200,
    json: async () => {
      controller.abort();
      throw aborted;
    },
  }));
  await assert.rejects(freeLeakCheckStatus(controller.signal), (error: unknown) => error === aborted);
});

test("sha1HexUpper：UTF-8 WebCrypto 结果与本机参考哈希一致且不发请求", async (t) => {
  const calls = stubFetch(t, {});
  for (const text of ["", "synthetic-password-fixture", "合成密码夹具🔐"]) {
    assert.equal(await sha1HexUpper(text), createHash("sha1").update(text).digest("hex").toUpperCase());
  }
  assert.equal(calls.length, 0);
});

test("本机密码比对：命中、未命中、填充零次、大小写与 CRLF", () => {
  const range = `  ${SUFFIX.toLowerCase()}:7  \r\n${OTHER_SUFFIX}:0\r\n\r\n`;
  assert.equal(countPasswordSuffixMatches(range, SUFFIX), 7);
  assert.equal(countPasswordSuffixMatches(range, SUFFIX.toLowerCase()), 7);
  assert.equal(countPasswordSuffixMatches(range, OTHER_SUFFIX), 0);
  assert.equal(countPasswordSuffixMatches(range, "C".repeat(35)), 0);
});

test("本机密码比对：空响应、畸形行、重复后缀均不能伪装为未命中", () => {
  const malformed = [
    "", " \r\n ", "not-a-range", `${SUFFIX}:-1`, `${SUFFIX}:1.5`, `${SUFFIX}:1000000000000`,
    `${SUFFIX.slice(1)}:7`, `${SUFFIX}:7\ninvalid-row`, `${SUFFIX}:7\n${SUFFIX.toLowerCase()}:8`,
  ];
  for (const range of malformed) {
    assert.throws(() => countPasswordSuffixMatches(range, SUFFIX), /响应格式异常/);
  }
  assert.throws(() => countPasswordSuffixMatches(`${SUFFIX}:7`, "invalid-suffix"), /响应格式异常/);
});
