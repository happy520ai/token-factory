// 登录前放行清单的回归测试（纯 ESM，不依赖 tsx）。
//
// 为什么单独有这个文件：扫码登录只有在 /api/pairing/{start,poll,finish} 被
// 放行时才可能工作 —— 它本身就是「还没有会话」时用的。而设备台账与撤销必须
// 继续留在管理员鉴权之后。这两条都容易被后续改动无声破坏，且破坏了只会在
// 真机上表现为「扫码登录莫名 401」，所以钉死在这里。
//
// Node ≥22.6 可原生剥离 TS 类型，因此这里直接 import .ts 源码。

import { test } from "node:test";
import assert from "node:assert/strict";
import { isPreAuthPath, preAuthPaths } from "../apps/server/src/pre-auth.ts";

test("扫码登录三步必须在登录前放行", () => {
  for (const path of ["/api/pairing/start", "/api/pairing/poll", "/api/pairing/finish"]) {
    assert.equal(isPreAuthPath(path), true, `${path} 不放行会让扫码登录死锁`);
  }
});

test("设备台账与撤销必须留在鉴权之后", () => {
  assert.equal(isPreAuthPath("/api/pairing/devices"), false);
  assert.equal(isPreAuthPath("/api/pairing/devices/abc"), false);
});

test("登录/登出/会话/健康检查仍然放行", () => {
  for (const path of ["/api/login", "/api/logout", "/api/session", "/api/healthz"]) {
    assert.equal(isPreAuthPath(path), true, path);
  }
});

test("其余管理接口一律需要鉴权，且未知的 pairing 子路径不白送", () => {
  for (const path of [
    "/api/status",
    "/api/accounts",
    "/api/benefits",
    "/api/pairing/unknown",
    "/api/pairing/start/extra",
    "/gw/v1/chat/completions",
    "/",
    "",
  ]) {
    assert.equal(isPreAuthPath(path), false, path);
  }
});

test("清单无重复且排序稳定，便于 diff 审阅", () => {
  assert.deepEqual(preAuthPaths, [...new Set(preAuthPaths)].sort());
  assert.ok(preAuthPaths.length >= 7, `实际 ${preAuthPaths.length} 条`);
});
