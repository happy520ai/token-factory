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
//   npm run image -- "一只猫" --model aihorde/auto   AI Horde（异步队列）
//   npm run image -- --list          只列可生图的模型
//
// AI Horde（`aihorde/` 前缀模型）走异步任务：同一个 `/api/image/generate`
// 提交后返回 202 {ok,job}，命令行随后每 5 秒轮询 `/api/image/jobs/:id`
// 直到完成/失败；长队列不重提交。默认 10 分钟超时上限，超时只报任务 ID
// 不取消（任务仍在服务端排队）。尺寸默认 512x512，可选 768x768 / 1024x1024。
//
// 凭据从 data/admin-token.txt 读（只在内存里用，不打印）。

import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const dataDir = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const PLATFORM = process.env.PLATFORM_BASE || "http://127.0.0.1:8480";

const HORDE_PREFIX = "aihorde/";
const HORDE_SIZES = ["512x512", "768x768", "1024x1024"];
// 轮询间隔 / 超时上限可用环境变量覆盖（测试提速用），默认 5s / 10min。
const HORDE_POLL_MS = Number(process.env.IMAGE_HORDE_POLL_MS) || 5000;
const HORDE_TIMEOUT_MS = Number(process.env.IMAGE_HORDE_TIMEOUT_MS) || 600_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isHordeModel = (model) => model.startsWith(HORDE_PREFIX);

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
  const options = { prompt: "", size: "1024x1024", sizeGiven: false, model: "", list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") {
      options.list = true;
    } else if (arg === "--size") {
      options.size = argv[++i] ?? options.size;
      options.sizeGiven = true;
    } else if (arg === "--model") {
      options.model = argv[++i] ?? "";
    } else if (!arg.startsWith("--") && !options.prompt) {
      options.prompt = arg;
    }
  }
  return options;
}

/** Horde 状态行：排队显示位置与预计等待，处理中显示工作者状态。 */
function printHordeStatus(snapshot) {
  if (snapshot.state === "queued") {
    const wait =
      typeof snapshot.wait_time === "number" ? ` · 预计 ~${snapshot.wait_time} 秒` : "";
    console.log(`排队中… 第 ${snapshot.queue_position ?? "?"} 位${wait}`);
  } else if (snapshot.state === "processing") {
    console.log("生成中… Horde 工作者处理中");
  }
}

/**
 * Horde 异步任务：提交应答的快照交给这里，按固定间隔查询直到终态。
 * 不重提交：队列再长也只轮询；超过上限时把任务 ID 交给用户，进程以失败退出。
 * pollMs/timeoutMs 可被调用方覆盖（测试提速用），默认取模块常量。
 */
async function waitForHordeJob(submitted, { pollMs = HORDE_POLL_MS, timeoutMs = HORDE_TIMEOUT_MS } = {}) {
  const job = submitted?.job;
  if (!job?.id) throw new Error("Horde 提交应答缺少任务快照（job.id）");
  console.log(
    `Horde 任务已提交：${job.id}（每 ${Math.round(pollMs / 1000)}s 轮询，超时上限 ${Math.round(timeoutMs / 1000)}s）`,
  );
  printHordeStatus(job);
  let snapshot = job;
  const deadline = Date.now() + timeoutMs;
  while (snapshot.state === "queued" || snapshot.state === "processing") {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.error(
        `Horde 任务超时（上限 ${Math.round(timeoutMs / 1000)}s），未取消也不重提交；任务 ID：${job.id}（仍在服务端排队/处理）`,
      );
      process.exitCode = 1;
      return null;
    }
    await sleep(Math.min(pollMs, remaining));
    const polled = await call(`/api/image/jobs/${encodeURIComponent(job.id)}`);
    snapshot = polled?.job ?? snapshot;
    printHordeStatus(snapshot);
  }
  if (snapshot.state !== "completed") {
    const reason = snapshot.error || (snapshot.state === "cancelled" ? "任务已取消" : `状态 ${snapshot.state}`);
    console.error(`Horde 任务失败（任务 ID：${job.id}）：${reason}`);
    process.exitCode = 1;
    return null;
  }
  return snapshot;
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
    console.log(
      "说明：--model 选 aihorde/ 前缀时走 AI Horde 异步队列（尺寸 512x512|768x768|1024x1024，默认 512x512，不支持 2048）",
    );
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

  // Horde 默认 512x512（未显式传 --size 时）；显式给了不支持的档位只提醒不拦截。
  if (isHordeModel(model)) {
    if (!options.sizeGiven) options.size = "512x512";
    else if (!HORDE_SIZES.includes(options.size)) {
      console.log(`提示：AI Horde 建议 ${HORDE_SIZES.join(" / ")}，${options.size} 可能被上游拒绝`);
    }
  }

  console.log(`生成中… 模型=${model} 尺寸=${options.size}`);
  const payload = await call("/api/image/generate", {
    method: "POST",
    body: JSON.stringify({ model, prompt: options.prompt, size: options.size }),
  });

  // Horde 提交应答是 202 {ok,job}：进入轮询，直到完成/失败/超时。
  if (payload?.job) {
    const snapshot = await waitForHordeJob(payload);
    if (!snapshot) return;
    console.log(`已落盘：${snapshot.result.path}`);
    console.log(`  ${snapshot.result.size ?? options.size} · ${(snapshot.result.bytes / 1024).toFixed(0)} KB`);
    return;
  }

  const result = payload;
  console.log(`已落盘：${result.path}`);
  console.log(`  ${result.size ?? options.size} · ${(result.bytes / 1024).toFixed(0)} KB`);
}

// 导出供测试复用（进程内 stub fetch 跑通提交/轮询/超时逻辑）。
export { parseArgs, waitForHordeJob, printHordeStatus, isHordeModel, main, HORDE_SIZES };

// 直接执行时才跑 main；被测试 import 时不自动运行。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`生图失败：${error.message}`);
    process.exitCode = 1;
  });
}
