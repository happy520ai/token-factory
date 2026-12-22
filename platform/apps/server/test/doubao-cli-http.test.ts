import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, test } from "node:test";
import { DoubaoCliClient } from "../src/doubao-cli.js";
import { handleDoubaoCliGateway } from "../src/doubao-cli-gateway.js";

/**
 * 真 HTTP 路径：Fastify 实例 + 平台鉴权 + 网关骨架，CLI 用本地 Node 夹具。
 * 全部在本进程随机端口监听，不接触 8480/3065 或真实豆包登录。
 */
const SERVER_TOKEN = "doubao-fixture-token";

function fakeService(client) {
  const records = [];
  return {
    records,
    doubaoCliClient: client,
    store: {
      recordGatewayRequest(row) { records.push(row); },
      authenticate(token) { return token === SERVER_TOKEN ? { id: "client-1", kind: "client" } : null; },
    },
    sessionSecret: "fixture-session-secret",
  };
}

async function startApp(client) {
  const service = fakeService(client);
  const app = Fastify({ logger: false });
  app.all("/gw/*", async (request, reply) => {
    if (await handleDoubaoCliGateway(request, reply, service)) return;
    reply.code(418).send({ error: "fell through to engine forward" });
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const base = address.replace(/\/$/, "");
  return {
    service,
    url: `${base}/gw/v1/chat/completions`,
    close: async () => { client?.close(); await app.close(); },
  };
}

async function fixtureCli(root) {
  const file = join(root, "fixture-cli.mjs");
  // 真实调用里 system 文本与对话 JSON 一起走 stdin（`-p -`），夹具原样回显。
  await writeFile(file, `
import process from "node:process";
const args = process.argv.slice(2);
const effort = args[args.indexOf("--effort") + 1] ?? "";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (args.includes("--output-format") && args[args.indexOf("--output-format") + 1] === "json") {
    const toolResultCount = (input.match(/"role":"tool"/g) ?? []).length;
    const turn = toolResultCount >= 2
      ? { type: "final", content: "continued" }
      : { type: "tool_call", name: "echo", arguments: { text: toolResultCount ? "second" : "hello" } };
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: { type: "text", content: JSON.stringify(turn) }, tool_calls: [] }));
  } else {
    process.stdout.write(JSON.stringify({ effort, permission: args[args.indexOf("--permission-mode") + 1], prompt: input }));
  }
});
`, { encoding: "utf8" });
  await chmod(file, 0o755);
  return new DoubaoCliClient({
    cliPath: process.execPath,
    home: root,
    workDir: join(root, "work"),
    env: { PATH: process.env.PATH ?? "", HOME: root },
    cliArgs: [file],
  });
}

function post(url, body, token = SERVER_TOKEN) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("doubao-cli 网关（HTTP）", () => {
  test("未鉴权 401；非 doubao-cli 模型落回引擎转发", async () => {
    let root;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      const app = await startApp(await fixtureCli(root));
      assert.equal((await post(app.url, { model: "doubao-cli/auto", messages: [{ role: "user", content: "x" }] }, null)).status, 401);
      const other = await post(app.url, { model: "vibe/zai-glm-5-3-flash", messages: [{ role: "user", content: "x" }] });
      assert.equal(other.status, 418);
      await app.close();
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("非流式返回 chat.completion，并把文件与档位传给 CLI", async () => {
    let root;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      const app = await startApp(await fixtureCli(root));
      const response = await post(app.url, {
        model: "doubao-cli/auto",
        messages: [{ role: "user", content: "你好" }],
        reasoning_effort: "medium",
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-doubao-stream-mode"), "buffered");
      const body = await response.json();
      assert.equal(body.object, "chat.completion");
      assert.equal(body.model, "doubao-cli/auto");
      const content = JSON.parse(body.choices[0].message.content);
      assert.deepEqual(content, { effort: "medium", permission: "ask_always", prompt: content.prompt });
      assert.match(content.prompt, /text-only conversation assistant/, "system preamble must reach the CLI via stdin");
      assert.ok(content.prompt.endsWith(JSON.stringify([{ role: "user", content: "你好" }])), "conversation JSON follows the system text");
      assert.equal(app.service.records.length, 1);
      assert.equal(app.service.records[0].engine, "direct");
      assert.equal(app.service.records[0].status, 200);
      await app.close();
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("stream:true 只发缓冲 SSE（内容块 + stop + DONE）", async () => {
    let root;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      const app = await startApp(await fixtureCli(root));
      const response = await post(app.url, {
        model: "doubao-cli/auto",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
      const text = await response.text();
      const events = text.split("\n\n").filter(Boolean).map((line) => line.replace(/^data: /, ""));
      assert.equal(events.at(-1), "[DONE]");
      assert.equal(events.length, 3);
      assert.equal(JSON.parse(events[1]).choices[0].finish_reason, "stop");
      await app.close();
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("实验入口返回客户端 tool_calls，ZCode 执行后可安全续轮且续轮令牌一次性", async () => {
    let root;
    let app;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      app = await startApp(await fixtureCli(root));
      const tools = [{ type: "function", function: { name: "echo", description: "Echo text", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } }];
      const firstMessages = [{ role: "user", content: "call echo" }];
      const first = await post(app.url, { model: "doubao-cli/auto-tools-experimental", messages: firstMessages, tools });
      assert.equal(first.status, 200, await first.clone().text());
      const firstBody = await first.json();
      const choice = firstBody.choices[0];
      assert.equal(choice.finish_reason, "tool_calls");
      assert.equal(choice.message.tool_calls[0].function.name, "echo");
      const callId = choice.message.tool_calls[0].id;
      assert.match(callId, /^dbt-[0-9a-f]{24}-1$/);

      const continuationBody = {
        model: "doubao-cli/auto-tools-experimental", tools,
        messages: [...firstMessages, choice.message, { role: "tool", tool_call_id: callId, content: "hello" }],
      };
      const continued = await post(app.url, continuationBody);
      assert.equal(continued.status, 200);
      const continuedBody = await continued.json();
      assert.equal(continuedBody.choices[0].finish_reason, "tool_calls");
      const secondAssistant = continuedBody.choices[0].message;
      assert.match(secondAssistant.tool_calls[0].id, /^dbt-[0-9a-f]{24}-2$/);
      const secondContinuation = {
        model: "doubao-cli/auto-tools-experimental", tools,
        messages: [...continuationBody.messages, secondAssistant, { role: "tool", tool_call_id: secondAssistant.tool_calls[0].id, content: "second" }],
      };
      const finalTurn = await post(app.url, secondContinuation);
      assert.equal(finalTurn.status, 200);
      assert.equal((await finalTurn.json()).choices[0].message.content, "continued");

      const replay = await post(app.url, continuationBody);
      assert.equal(replay.status, 409);
      assert.equal((await replay.json()).error.code, "doubao_cli_continuation_replayed");
      assert.equal(app.service.records.length, 4);
    } finally {
      await app?.close();
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("stream:true emits a valid buffered tool_calls SSE turn", async () => {
    let root;
    let app;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      app = await startApp(await fixtureCli(root));
      const response = await post(app.url, {
        model: "doubao-cli/auto-tools-experimental",
        messages: [{ role: "user", content: "call echo" }],
        tools: [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false } } }],
        stream: true,
      });
      assert.equal(response.status, 200);
      const events = (await response.text()).split("\n\n").filter(Boolean).map((line) => line.replace(/^data: /, ""));
      assert.equal(events.at(-1), "[DONE]");
      const toolEvent = JSON.parse(events[0]);
      assert.equal(toolEvent.choices[0].delta.tool_calls[0].function.name, "echo");
      assert.equal(JSON.parse(events[1]).choices[0].finish_reason, "tool_calls");
    } finally {
      await app?.close();
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("实验入口拒绝错配工具结果与篡改调用参数", async () => {
    let root;
    let app;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      app = await startApp(await fixtureCli(root));
      const tools = [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } }];
      const messages = [{ role: "user", content: "call echo" }];
      const first = await post(app.url, { model: "doubao-cli/auto-tools-experimental", messages, tools });
      const assistant = (await first.json()).choices[0].message;
      const callId = assistant.tool_calls[0].id;
      const forged = await post(app.url, { model: "doubao-cli/auto-tools-experimental", tools, messages: [...messages, { ...assistant, tool_calls: [{ ...assistant.tool_calls[0], function: { ...assistant.tool_calls[0].function, arguments: "{}" } }] }, { role: "tool", tool_call_id: callId, content: "result" }] });
      assert.equal(forged.status, 400);
      const wrongId = await post(app.url, { model: "doubao-cli/auto-tools-experimental", tools, messages: [...messages, assistant, { role: "tool", tool_call_id: "not-issued", content: "result" }] });
      assert.equal(wrongId.status, 400);
    } finally {
      await app?.close();
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("工具调用、超长请求体、非 JSON 与其它端点都被明确拒绝", async () => {
    let root;
    try {
      root = await mkdtemp(join(tmpdir(), "doubao-gw-"));
      const app = await startApp(await fixtureCli(root));
      const tools = await post(app.url, { model: "doubao-cli/auto", messages: [{ role: "user", content: "x" }], tools: [] });
      assert.equal(tools.status, 400);
      const long = await post(app.url, {
        model: "doubao-cli/auto",
        messages: [{ role: "user", content: "长".repeat(30_000) }],
      });
      assert.equal(long.status, 413);
      const notJson = await fetch(app.url, {
        method: "POST",
        headers: { "content-type": "text/plain", authorization: `Bearer ${SERVER_TOKEN}` },
        body: JSON.stringify({ model: "doubao-cli/auto", messages: [{ role: "user", content: "x" }] }),
      });
      assert.equal(notJson.status, 415);
      const wrongUrl = await fetch(app.url.replace("/chat/completions", "/responses"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${SERVER_TOKEN}` },
        body: JSON.stringify({ model: "doubao-cli/auto", messages: [{ role: "user", content: "x" }] }),
      });
      assert.equal(wrongUrl.status, 400);
      await app.close();
    } finally {
      if (root) await rm(root, { recursive: true, force: true });
    }
  });

  test("未启用时 503，账本仍记下这次请求", async () => {
    const app = await startApp(null);
    const response = await post(app.url, { model: "doubao-cli/auto", messages: [{ role: "user", content: "x" }] });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, "doubao_cli_unavailable");
    assert.equal(app.service.records.at(-1).status, 503);
    await app.close();
  });
});
