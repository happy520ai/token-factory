#!/usr/bin/env node
// 生图命令行入口：一句提示词 → 一张落盘的图。
//
// 走控制台自己的生图端点（`/api/image/generate`），而不是直接打引擎：
//   - 端点内部会调网关的图片通道，走完整的模型路由与账号调度；
//   - 图由服务端落盘到 `data/images/`，命令结束时把路径打出来。
//
// 用法：
//   npm run image -- "一只戴宇航头盔的橘猫"
//   npm run image -- "一座雾中的山" --size 2048x2048
//   npm run image -- "一只猫" --model pool/raccoon-image
//   npm run image -- --list          只列可生图的模型
//
// 凭据从 data/admin-token.txt 读（只在内存里用，不打印）。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dataDir = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const PLATFORM = process.env.PLATFORM_BASE || "http://127.0.0.1:8480";

function adminToken() {
  const file = join(dataDir, "admin-token.txt");
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw new Error(`找不到 admin token：${file}（平台还没初始化？）`);
  }
}

async function call(path, options = {}) {
  const response = await fetch(`${PLATFORM}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${adminToken()}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }
  if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
  return payload;
}

function parseArgs(argv) {
  const options = { prompt: "", size: "1024x1024", model: "", list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") {
      options.list = true;
    } else if (arg === "--size") {
      options.size = argv[++i] ?? options.size;
    } else if (arg === "--model") {
      options.model = argv[++i] ?? "";
    } else if (!arg.startsWith("--") && !options.prompt) {
      options.prompt = arg;
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.list) {
    const payload = await call("/api/image/models");
    const items = payload?.items ?? [];
    if (!items.length) {
      console.log("池内没有可生图的模型（引擎目录里 kind=image 且声明能生图的条目为空）");
      return;
    }
    console.log(`可生图的模型 ${items.length} 个：`);
    for (const item of items) {
      console.log(`  ${item.id}${item.ownedBy ? `  (${item.ownedBy})` : ""}`);
    }
    return;
  }

  if (!options.prompt) {
    console.log('用法：npm run image -- "提示词" [--size 1024x1024|2048x2048] [--model <id>]');
    console.log("      npm run image -- --list");
    process.exitCode = 1;
    return;
  }

  let model = options.model;
  if (!model) {
    const payload = await call("/api/image/models");
    const items = payload?.items ?? [];
    if (!items.length) {
      console.log("池内没有可生图的模型，先接一个能生图的账号池");
      process.exitCode = 1;
      return;
    }
    model = items[0].id;
  }

  console.log(`生成中… 模型=${model} 尺寸=${options.size}`);
  const result = await call("/api/image/generate", {
    method: "POST",
    body: JSON.stringify({ model, prompt: options.prompt, size: options.size }),
  });
  console.log(`已落盘：${result.path}`);
  console.log(`  ${result.size ?? options.size} · ${(result.bytes / 1024).toFixed(0)} KB`);
}

main().catch((error) => {
  console.error(`生图失败：${error.message}`);
  process.exitCode = 1;
});
