#!/usr/bin/env node
// 轮询 StepCode 官方 OAuth 登录流，拿到 step_plan 通道的 credential.api_key，
// 并立即验证它能否在 /step_plan/v1 通道调用。
//
// 凭据只在内存中使用并写回 ~/.stepcode/auth.json（该文件本就是 StepCode 的登录态存放处），
// 任何输出都不打印明文 key。
//
// 用法：node scripts/stepcode-oauth-poll.mjs [--state <file>] [--apply]

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import https from "node:https";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE_FILE = process.env.STEPCODE_OAUTH_STATE || join(ROOT, ".pm", ".runtime", "stepcode-oauth-flow.json");
const AUTH_FILE = "C:/Users/Administrator/.stepcode/auth.json";
const APPLY = process.argv.includes("--apply");

function req(path, method, body, pollToken) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : "";
    const headers = { accept: "application/json", authorization: `Bearer ${pollToken}` };
    if (body) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(data);
    }
    const r = https.request(
      { host: "platform.stepfun.com", path, method, headers },
      (x) => {
        let d = "";
        x.on("data", (c) => (d += c));
        x.on("end", () => resolve({ c: x.statusCode, b: d }));
      },
    );
    r.on("error", (e) => resolve({ c: 0, b: String(e.message) }));
    r.setTimeout(20_000, () => {
      r.destroy();
      resolve({ c: 0, b: "timeout" });
    });
    if (data) r.write(data);
    r.end();
  });
}

function apiCall(path, body, apiKey, extra = {}) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const r = https.request(
      {
        host: "api.stepfun.com",
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
          Authorization: `Bearer ${apiKey}`,
          ...extra,
        },
      },
      (x) => {
        let d = "";
        x.on("data", (c) => (d += c));
        x.on("end", () => resolve({ c: x.statusCode, b: d }));
      },
    );
    r.on("error", (e) => resolve({ c: 0, b: String(e.message) }));
    r.setTimeout(60_000, () => {
      r.destroy();
      resolve({ c: 0, b: "timeout" });
    });
    r.write(data);
    r.end();
  });
}

async function main() {
  if (!existsSync(STATE_FILE)) {
    console.error(`找不到授权状态文件：${STATE_FILE}`);
    return 1;
  }
  const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  console.log(`轮询 flow_id=${state.flowId}`);

  let ready = null;
  for (let i = 0; i < 60; i += 1) {
    const p = await req(`/api/stdhttp/v1/cli-login/poll/${encodeURIComponent(state.flowId)}`, "GET", null, state.pollToken);
    let payload = null;
    try {
      payload = JSON.parse(p.b);
    } catch {
      payload = null;
    }
    if (payload?.state === "ready") {
      ready = payload;
      break;
    }
    if (payload?.state === "failed") {
      console.error(`授权失败：${payload.reason ?? "unknown"}`);
      return 1;
    }
    if (i % 5 === 0) console.log(`  pending (${i * 2}s)`);
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!ready) {
    console.error("超时未收到授权确认");
    return 1;
  }

  const apiKey = ready.credential?.api_key;
  if (!apiKey) {
    console.error("授权成功但响应里没有 credential.api_key");
    return 1;
  }
  console.log(`授权成功，uid=${ready.uid ?? "-"}，api_key 长度=${apiKey.length}`);
  const credState = ready.credential?.state;
  const loginError = ready.credential?.error;

  // 立即验证两个通道
  const probe = await apiCall(
    "/step_plan/v1/chat/completions",
    { model: "step-5", messages: [{ role: "user", content: "say OK" }], max_tokens: 64 },
    apiKey,
  );
  let detail = probe.b.slice(0, 300);
  try {
    const j = JSON.parse(probe.b);
    detail = j.error?.message ?? `model=${j.model} content=${JSON.stringify(j.choices?.[0]?.message?.content ?? "").slice(0, 80)}`;
  } catch {
    /* keep raw */
  }
  console.log(`/step_plan/v1 -> ${probe.c} ${detail}`);

  if (APPLY && probe.c === 200) {
    const auth = JSON.parse(readFileSync(AUTH_FILE, "utf8"));
    auth.step = {
      ...auth.step,
      access: apiKey,
      refresh: "step-static-credential",
      expires: 9007199254740991,
      profile: "step_plan",
      obtainedAt: new Date().toISOString(),
      ...(ready.uid ? { uid: String(ready.uid) } : {}),
    };
    mkdirSync(dirname(AUTH_FILE), { recursive: true });
    writeFileSync(AUTH_FILE, `${JSON.stringify(auth, null, 2)}\n`, "utf8");
    console.log(`已更新 ${AUTH_FILE} 的 step.access`);
  } else if (APPLY) {
    console.log("通道验证未通过，不更新 auth.json");
  }

  console.log(`credential.state=${credState ?? "-"} error=${loginError ?? "-"}`);
  return probe.c === 200 ? 0 : 2;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`错误：${error.message}`);
    process.exitCode = 1;
  });
