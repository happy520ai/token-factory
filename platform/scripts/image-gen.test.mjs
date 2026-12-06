import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

// 生图 CLI 的 Horde 异步流程测试。
//
// 注意：本沙箱里子进程无法建立回环 TCP（fetch / http.get 均挂起），所以
// 不用「mock 服务器 + spawnSync」方案；改为进程内 stub globalThis.fetch
// 模拟平台端点，直接调用 image-gen.mjs 导出的 main / waitForHordeJob，
// 不打真实实例、不重启 8480。真实子进程只做语法与用法检查（无网络依赖）。

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/image-gen.mjs");
const tokenFile = join(root, "data/admin-token.txt");
const localOptions = { skip: !existsSync(tokenFile) };

// 模块常量（轮询间隔等）在 import 时读 env，必须先设再动态 import。
process.env.IMAGE_HORDE_POLL_MS = "20";
process.env.IMAGE_HORDE_TIMEOUT_MS = "30000";
const mod = await import(pathToFileURL(script).href);
const { main, parseArgs, waitForHordeJob, isHordeModel } = mod;

const HORDE_RESULT = {
  path: "F:/mock/images/mock.png",
  fileName: "mock.png",
  bytes: 1234,
  size: "512x512",
  model: "aihorde/auto",
  url: "/api/image/files/mock.png",
};

const DEFAULT_MODELS = [
  { id: "aihorde/auto", name: "AI Horde (auto)", ownedBy: "aihorde" },
  { id: "pool/plain", name: "Plain", ownedBy: "pool" },
];

/**
 * 进程内 mock 平台：POST /api/image/generate（Horde → 202 {ok,job}，普通 →
 * 同步结果）、GET /api/image/jobs/:id（按 mode 驱动状态机）、GET /api/image/models。
 * mode: "complete"（两次轮询后完成）| "timeout"（永远排队）| "fail"（返回失败）。
 */
function createPlatformStub({ mode = "complete", models = DEFAULT_MODELS, preseed = [] } = {}) {
  const calls = [];
  const jobs = new Map();
  let jobSeq = 0;
  for (const job of preseed) {
    jobs.set(job.id, { polls: 0, ...job });
  }
  const respond = (status, payload) => ({
    ok: status < 400,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  });
  const stub = async (path, init = {}) => {
    const url = new URL(path, "http://platform.local");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init.method ?? "GET", path: url.pathname, body });
    if (url.pathname === "/api/image/models") return respond(200, { items: models });
    if (url.pathname === "/api/image/generate") {
      if (isHordeModel(body?.model)) {
        jobSeq += 1;
        const job = { id: `job-${jobSeq}`, state: "queued", model: body.model, size: body.size ?? "512x512" };
        jobs.set(job.id, job);
        return respond(202, { ok: true, job });
      }
      return respond(200, {
        ok: true,
        path: "F:/mock/images/plain.png",
        fileName: "plain.png",
        bytes: 2048,
        size: body?.size ?? "1024x1024",
        model: body?.model,
        url: "/api/image/files/plain.png",
      });
    }
    const match = /^\/api\/image\/jobs\/(.+)$/.exec(url.pathname);
    if (match) {
      const job = jobs.get(decodeURIComponent(match[1]));
      if (!job) return respond(404, { error: "mock 无此任务" });
      job.polls = (job.polls ?? 0) + 1;
      if (mode === "timeout") {
        job.state = "queued";
        job.queue_position = 99;
        job.wait_time = 3600;
      } else if (mode === "fail") {
        job.state = "failed";
        job.error = "mock：工作者拒绝任务";
      } else if (job.polls >= 2) {
        job.state = "completed";
        job.result = HORDE_RESULT;
      } else {
        job.state = "processing";
        job.queue_position = 1;
        job.wait_time = 30;
      }
      return respond(200, { job });
    }
    return respond(404, { error: `mock 未实现 ${url.pathname}` });
  };
  return { stub, calls, jobs };
}

function installFetch(stub) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return () => {
    globalThis.fetch = original;
  };
}

function captureConsole() {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args) => out.push(args.map(String).join(" "));
  console.error = (...args) => err.push(args.map(String).join(" "));
  return {
    out,
    err,
    restore: () => {
      console.log = log;
      console.error = error;
    },
  };
}

/** 进程内跑 main：临时改 process.argv，结束后恢复。 */
async function runMain(args) {
  const realArgv = process.argv;
  const savedExitCode = process.exitCode;
  process.argv = [realArgv[0], realArgv[1] ?? script, ...args];
  try {
    await main();
    return process.exitCode;
  } finally {
    process.argv = realArgv;
    process.exitCode = savedExitCode;
  }
}

test("image-gen.mjs passes syntax validation", () => {
  const check = spawnSync(process.execPath, ["--check", script], { encoding: "utf8", windowsHide: true });
  assert.equal(check.status, 0, check.stderr);
});

test("usage without args exits non-zero and does not touch the network", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /用法/);
  assert.doesNotMatch(result.stdout + result.stderr, /sk-[A-Za-z0-9_-]{10,}/);
});

test("parseArgs tracks whether --size was given explicitly", () => {
  const withSize = parseArgs(["一只猫", "--size", "768x768"]);
  assert.equal(withSize.sizeGiven, true);
  assert.equal(withSize.size, "768x768");
  const withoutSize = parseArgs(["一只猫"]);
  assert.equal(withoutSize.sizeGiven, false);
  assert.equal(withoutSize.size, "1024x1024");
});

test("aihorde model via main: submit once with 512x512 default, poll to completion", localOptions, async () => {
  const platform = createPlatformStub({ mode: "complete" });
  const restoreFetch = installFetch(platform.stub);
  const console_ = captureConsole();
  try {
    const exitCode = await runMain(["一只猫", "--model", "aihorde/auto"]);
    assert.notEqual(exitCode, 1);
    assert.match(console_.out.join("\n"), /Horde 任务已提交：job-1/);
    assert.match(console_.out.join("\n"), /生成中… Horde 工作者处理中/);
    assert.match(console_.out.join("\n"), /已落盘：F:\/mock\/images\/mock\.png/);
    // 未传 --size：Horde 默认 512x512；全程只 POST 一次（不重提交）
    const submits = platform.calls.filter((c) => c.method === "POST" && c.path === "/api/image/generate");
    assert.equal(submits.length, 1);
    assert.equal(submits[0].body.size, "512x512");
    assert.ok(platform.calls.some((c) => c.path.startsWith("/api/image/jobs/")), "应有轮询请求");
  } finally {
    restoreFetch();
    console_.restore();
  }
});

test("aihorde timeout: bounded, reports job id, never resubmits", localOptions, async () => {
  const platform = createPlatformStub({ mode: "timeout", preseed: [{ id: "job-x", state: "queued", model: "aihorde/auto", size: "512x512" }] });
  const restoreFetch = installFetch(platform.stub);
  const console_ = captureConsole();
  const savedExitCode = process.exitCode;
  try {
    const snapshot = await waitForHordeJob(
      { job: { id: "job-x", state: "queued", model: "aihorde/auto", size: "512x512", queue_position: 99 } },
      { pollMs: 20, timeoutMs: 150 },
    );
    assert.equal(snapshot, null);
    const errText = console_.err.join("\n");
    assert.match(errText, /超时/);
    assert.match(errText, /任务 ID：job-x/);
    assert.equal(process.exitCode, 1);
    // 只有轮询 GET，没有第二次提交
    assert.equal(platform.calls.filter((c) => c.method === "POST").length, 0);
    assert.ok(platform.calls.some((c) => c.path.startsWith("/api/image/jobs/")));
  } finally {
    restoreFetch();
    console_.restore();
    process.exitCode = savedExitCode;
  }
});

test("aihorde failure: surfaces upstream error with job id", localOptions, async () => {
  const platform = createPlatformStub({ mode: "fail", preseed: [{ id: "job-y", state: "queued", model: "aihorde/auto", size: "768x768" }] });
  const restoreFetch = installFetch(platform.stub);
  const console_ = captureConsole();
  const savedExitCode = process.exitCode;
  try {
    const snapshot = await waitForHordeJob(
      { job: { id: "job-y", state: "queued", model: "aihorde/auto", size: "768x768" } },
      { pollMs: 20, timeoutMs: 5000 },
    );
    assert.equal(snapshot, null);
    const allText = console_.out.join("\n") + console_.err.join("\n");
    assert.match(allText, /mock：工作者拒绝任务/);
    assert.match(allText, /任务 ID：job-y/);
    assert.equal(process.exitCode, 1);
  } finally {
    restoreFetch();
    console_.restore();
    process.exitCode = savedExitCode;
  }
});

test("non-horde model keeps the synchronous flow without job endpoints", localOptions, async () => {
  const platform = createPlatformStub({ mode: "complete" });
  const restoreFetch = installFetch(platform.stub);
  const console_ = captureConsole();
  try {
    const exitCode = await runMain(["一只狗", "--model", "pool/plain"]);
    assert.notEqual(exitCode, 1);
    assert.match(console_.out.join("\n"), /已落盘：F:\/mock\/images\/plain\.png/);
    assert.equal(platform.calls.filter((c) => c.path.startsWith("/api/image/jobs/")).length, 0);
    assert.equal(platform.calls.filter((c) => c.path.startsWith("/api/image/generate")).length, 1);
  } finally {
    restoreFetch();
    console_.restore();
  }
});

test("--list goes through /api/image/models and prints horde entries", localOptions, async () => {
  const platform = createPlatformStub({ mode: "complete" });
  const restoreFetch = installFetch(platform.stub);
  const console_ = captureConsole();
  try {
    const exitCode = await runMain(["--list"]);
    assert.notEqual(exitCode, 1);
    assert.match(console_.out.join("\n"), /aihorde\/auto/);
    assert.ok(platform.calls.some((c) => c.path === "/api/image/models"));
  } finally {
    restoreFetch();
    console_.restore();
  }
});
