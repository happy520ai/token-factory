import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBytes, upstreamBodyCap } from "../src/gateway.js";

test("upstreamBodyCap: 命中 Meoo 的 1 MiB 上限", () => {
  const cap = upstreamBodyCap("pool/meoo-qwen3.8-max");
  assert.equal(cap?.limit, 1024 * 1024);
  assert.equal(cap?.label, "秒悟 Meoo");

  assert.equal(upstreamBodyCap("meoo-qwen3.8-flash")?.limit, 1024 * 1024);
  // 大小写不敏感，客户端可能改写模型名
  assert.equal(upstreamBodyCap("MEOO-Qwen3.8")?.limit, 1024 * 1024);
});

test("upstreamBodyCap: 未登记的模型返回 null", () => {
  assert.equal(upstreamBodyCap("pool/deepseek-v4.1-flash-max"), null);
  assert.equal(upstreamBodyCap("pool/LongCat-2.5"), null);
  assert.equal(upstreamBodyCap(""), null);
  assert.equal(upstreamBodyCap(null), null);
  assert.equal(upstreamBodyCap(undefined), null);
});

test("formatBytes: 字节与 MiB 可读化", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024 * 1024), "1.0 MiB");
  assert.equal(formatBytes(3_087_762), "2.9 MiB");
  assert.equal(formatBytes(20 * 1024 * 1024), "20 MiB");
});
