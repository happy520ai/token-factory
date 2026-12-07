import { test } from "node:test";
import assert from "node:assert/strict";
import { QuworkApiError, quworkCode, quworkPhone } from "../src/quwork-api.js";

test("QuworkApiError: 携带状态码与登录/微信标记，默认 502", () => {
  const plain = new QuworkApiError("boom");
  assert.equal(plain.name, "QuworkApiError");
  assert.equal(plain.statusCode, 502);
  assert.equal(plain.needsLogin, false);
  assert.equal(plain.wechatRequired, false);
  assert.ok(plain instanceof Error);

  const login = new QuworkApiError("need login", 401, true, true);
  assert.equal(login.statusCode, 401);
  assert.equal(login.needsLogin, true);
  assert.equal(login.wechatRequired, true);
});

test("quworkPhone: 接受 13-19 段的 11 位号并去空白", () => {
  assert.equal(quworkPhone("13800138000"), "13800138000");
  assert.equal(quworkPhone("  19912345678  "), "19912345678");
  for (const segment of ["3", "4", "5", "6", "7", "8", "9"]) {
    assert.equal(quworkPhone(`1${segment}000000000`), `1${segment}000000000`);
  }
});

test("quworkPhone: 拒绝非法号码，统一 400", () => {
  for (const value of [
    "",
    "   ",
    "12800138000", // 12 开头不合法
    "23800138000",
    "1380013800", // 10 位
    "138001380000", // 12 位
    "1380013800a",
    "+8613800138000",
    "138 0013 8000",
    null,
    undefined,
    13800138000,
  ]) {
    assert.throws(
      () => quworkPhone(value as unknown as string),
      (error: unknown) => {
        assert.ok(error instanceof QuworkApiError);
        assert.equal(error.statusCode, 400);
        assert.match(error.message, /11 位手机号/);
        return true;
      },
      String(value),
    );
  }
});

test("quworkCode: 接受 4-6 位数字验证码并去空白", () => {
  assert.equal(quworkCode("1234"), "1234");
  assert.equal(quworkCode("123456"), "123456");
  assert.equal(quworkCode("  12345 "), "12345");
});

test("quworkCode: 拒绝长度不符或非数字", () => {
  for (const value of ["", "123", "1234567", "12a4", "12 34", "١٢٣٤", null, 1234]) {
    assert.throws(
      () => quworkCode(value as unknown as string),
      (error: unknown) => {
        assert.ok(error instanceof QuworkApiError);
        assert.equal(error.statusCode, 400);
        assert.match(error.message, /4–6 位短信验证码/);
        return true;
      },
      String(value),
    );
  }
});
