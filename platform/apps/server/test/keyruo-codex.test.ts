import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { KEYRUO_CODEX_MODEL, KeyruoCodexError, keyruoCodexDynamicTools, keyruoCodexConfig, openKeyruoCodexSession, resolveWorkspaceRead } from "../src/keyruo-codex.js";
import { KEYRUO_GATEWAY_MODEL, KEYRUO_GATEWAY_MODELS, prepareKeyruoCodexRequest } from "../src/keyruo-codex-gateway.js";

/**
 * 离线约束：KeyRuo Codex 后端只开一个模型、只读沙箱、只读文本工具，
 * 且请求体里出现工具/生成参数时明确拒绝。上游对话在真实环境里单独验收；
 * 这里用本地假 app-server 钉住协议与边界，不连真实端口、不碰真实上游。
 */
describe("KeyRuo Codex 入口边界", () => {
  test("只接受 keyruo-codex/ 的两个固定模型", () => {
    assert.equal(KEYRUO_GATEWAY_MODEL, `keyruo-codex/${KEYRUO_CODEX_MODEL}`);
    assert.deepEqual([...KEYRUO_GATEWAY_MODELS], ["keyruo-codex/gpt-6.1-sol", "keyruo-codex/gpt-6.3-astra"]);
    assert.throws(() => prepareKeyruoCodexRequest({ model: "keyruo-codex/gpt-6.2-sol", messages: [{ role: "user", content: "x" }] }), KeyruoCodexError);
    assert.throws(() => prepareKeyruoCodexRequest({ model: "pool/keyruo-gpt-6.1-sol", messages: [{ role: "user", content: "x" }] }), KeyruoCodexError);
  });

  test("生成参数仍拒绝；图片消息仍拒绝；无 tools 时保持纯文本限制", () => {
    assert.throws(() => prepareKeyruoCodexRequest({ model: KEYRUO_GATEWAY_MODEL, messages: [{ role: "user", content: "x" }], temperature: 0 }), KeyruoCodexError);
    assert.throws(() => prepareKeyruoCodexRequest({ model: KEYRUO_GATEWAY_MODEL, messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] }), KeyruoCodexError);
    // 无 tools：tool 消息（续跑形态）不允许。
    assert.throws(() => prepareKeyruoCodexRequest({ model: KEYRUO_GATEWAY_MODEL, messages: [{ role: "user", content: "x" }, { role: "tool", tool_call_id: "k-1-a", content: "r" }] }), KeyruoCodexError);
  });

  test("客户端工具声明校验：最多 32 个、安全标识符、标准 parameters 字段", () => {
    const tool = { type: "function", function: { name: "safe_tool-1", description: "d", parameters: { type: "object" } } };
    const normalized = keyruoCodexDynamicTools([tool]);
    assert.equal(normalized.length, 1);
    assert.equal(normalized[0].name, "safe_tool-1");
    assert.deepEqual(normalized[0].inputSchema, { type: "object" });
    // OpenAI 标准 parameters 优先；个别客户端的 inputSchema 也兼容。
    const alt = keyruoCodexDynamicTools([{ type: "function", function: { name: "t2", inputSchema: { type: "object" } } }]);
    assert.equal(alt[0].name, "t2");
    assert.deepEqual(alt[0].inputSchema, { type: "object" });
    assert.throws(() => keyruoCodexDynamicTools([]), KeyruoCodexError);
    assert.throws(() => keyruoCodexDynamicTools(Array.from({ length: 33 }, () => tool)), KeyruoCodexError);
    assert.throws(() => keyruoCodexDynamicTools([{ type: "function", function: { name: "9bad", parameters: {} } }]), KeyruoCodexError);
    assert.throws(() => keyruoCodexDynamicTools([{ type: "function", function: { name: "x" } }]), KeyruoCodexError);
    assert.throws(() => keyruoCodexDynamicTools([{ type: "function", function: { name: "a", parameters: {} } }, { type: "function", function: { name: "a", parameters: {} } }]), KeyruoCodexError);
    assert.throws(() => keyruoCodexDynamicTools([{ type: "custom", function: { name: "a", parameters: {} } }]), KeyruoCodexError);
  });

  test("带 tools 的请求接受声明，并识别续跑形态（assistant tool_calls + tool 结果）", () => {
    const tools = [{ type: "function" as const, function: { name: "lookup", description: "d", parameters: { type: "object" as const } } }];
    const prepared = prepareKeyruoCodexRequest({
      model: KEYRUO_GATEWAY_MODEL,
      tools,
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: null, tool_calls: [{ id: "keyruo-" + "a".repeat(24) + "-call-1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] },
        { role: "tool", tool_call_id: "keyruo-" + "a".repeat(24) + "-call-1", content: "result-text" },
      ],
    });
    assert.equal(prepared.continuation?.token, "a".repeat(24));
    assert.equal(prepared.continuation?.callId, "call-1");
    assert.equal(prepared.continuation?.result, "result-text");
    assert.equal(prepared.continuation?.name, "lookup");
    assert.equal(prepared.clientTools.length, 1);
    // 新回合仍以 user 结束；assistant tool_calls 后缺 tool 结果要拒绝。
    assert.throws(() => prepareKeyruoCodexRequest({
      model: KEYRUO_GATEWAY_MODEL,
      tools,
      messages: [{ role: "user", content: "q" }, { role: "assistant", content: null, tool_calls: [{ id: "keyruo-" + "a".repeat(24) + "-call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] }],
    }), KeyruoCodexError);
    // tool 结果的 call_id 必须与上一条 assistant tool_calls 匹配。
    assert.throws(() => prepareKeyruoCodexRequest({
      model: KEYRUO_GATEWAY_MODEL,
      tools,
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: null, tool_calls: [{ id: "keyruo-" + "a".repeat(24) + "-call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "keyruo-" + "b".repeat(24) + "-call-9", content: "r" },
      ],
    }), KeyruoCodexError);
  });

  test("多轮文本保留角色、system 前置并附在提示词前", () => {
    const prepared = prepareKeyruoCodexRequest({
      model: KEYRUO_GATEWAY_MODEL,
      messages: [
        { role: "system", content: "RULES" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
      stream: true,
    });
    assert.equal(prepared.stream, true);
    assert.ok(prepared.prompt.startsWith("RULES"));
    assert.ok(prepared.prompt.includes('"role":"assistant"'));
    assert.throws(() => prepareKeyruoCodexRequest({ model: KEYRUO_GATEWAY_MODEL, messages: [{ role: "assistant", content: "x" }] }), KeyruoCodexError);
  });

  test("配置不继承用户 CODEX_HOME，只指向 KeyRuo responses 端点", () => {
    const config = keyruoCodexConfig();
    assert.match(config, /wire_api = "responses"/);
    assert.match(config, /base_url = "https:\/\/api\.keyruo\.com\/v1"/);
    assert.match(config, /requires_openai_auth = false/);
    assert.doesNotMatch(config, /croli|codinghub/);
  });

  test("read_file 只允许工作区内文本文件", () => {
    const workspace = mkdtempSync(join(tmpdir(), "keyruo-read-"));
    writeFileSync(join(workspace, "a.txt"), "ok");
    assert.equal(resolveWorkspaceRead(workspace, join(workspace, "a.txt")), join(workspace, "a.txt"));
    assert.equal(resolveWorkspaceRead(workspace, "a.txt"), join(workspace, "a.txt"));
    assert.throws(() => resolveWorkspaceRead(workspace, join(workspace, "..", "secret.txt")), KeyruoCodexError);
    assert.throws(() => resolveWorkspaceRead(workspace, join(tmpdir(), "outside.txt")), KeyruoCodexError);
    assert.throws(() => resolveWorkspaceRead(workspace, "binary.exe"), KeyruoCodexError);
  });

  test("假 app-server：协议往返与只读工具往返", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "keyruo-codex-ws-"));
    const codexHome = mkdtempSync(join(tmpdir(), "keyruo-codex-home-"));
    const probe = join(workspace, "probe.txt");
    writeFileSync(probe, "KEYRUO_TOOL_OK\n");
    const fakeBinary = join(mkdtempSync(join(tmpdir(), "keyruo-codex-bin-")), "fake-codex.mjs");
    // 假后端只实现握手 + 一轮：先要求 read_file，再把工具结果作为答案回完。
    writeFileSync(fakeBinary, `
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return out({ id: message.id, result: { userAgent: "fake", codexHome: ${JSON.stringify(codexHome)}, platformFamily: "windows", platformOs: "windows" } });
  if (message.method === "thread/start") return out({ id: message.id, result: { thread: { id: "thread-1" }, model: "gpt-6.1-sol" } });
  if (message.method === "turn/start") {
    out({ id: message.id, result: { turn: { id: "turn-1" } } });
    return out({ id: 900, method: "item/tool/call", params: { threadId: "thread-1", turnId: "turn-1", callId: "call-1", namespace: null, tool: "read_file", arguments: { path: ${JSON.stringify(probe.replace(/\\/g, "\\\\"))} } } });
  }
  if (message.id === 900 && message.result) {
    const text = message.result.contentItems[0].text;
    return out({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", text: String(text).trim() }] } } });
  }
});
`);
    const session = await openKeyruoCodexSession({
      binary: process.execPath,
      codexHome,
      workspace,
      apiKey: "sk-test-key",
      env: { ...process.env },
      turnTimeoutMs: 15_000,
      // 只替换 argv：真实 spawn 仍由本模块按 `app-server --stdio` 之外的参数传入。
      spawnProcess: ((command: string, _args: string[], options: object) => spawn(command, [fakeBinary], options as never)) as never,
    });
    try {
      const turn = await session.prompt("read the probe");
      assert.equal(turn.status, "completed");
      assert.equal(turn.text, "KEYRUO_TOOL_OK");
      assert.equal(turn.toolCalls.length, 1);
      assert.equal(turn.toolCalls[0].tool, "read_file");
    } finally {
      session.close();
    }
  });

  test("客户端工具：只挂起不执行，续跑同一回合，read_file 不注册", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "keyruo-client-ws-"));
    const codexHome = mkdtempSync(join(tmpdir(), "keyruo-client-home-"));
    const toolsFile = join(codexHome, "registered-tools.json");
    const fakeBinary = join(mkdtempSync(join(tmpdir(), "keyruo-client-bin-")), "fake-codex.mjs");
    // 假后端：第一轮只发 item/tool/call（客户端工具 lookup，绝不执行），等桥回传结果；
    // 第二轮直接 completed。动态工具清单写盘供断言。
    writeFileSync(fakeBinary, `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const lines = createInterface({ input: process.stdin });
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let turnCount = 0;
let currentTurn = "turn-1";
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return out({ id: message.id, result: { userAgent: "fake" } });
  if (message.method === "thread/start") {
    writeFileSync(process.env.FAKE_TOOLS_FILE, JSON.stringify(message.params.dynamicTools ?? []));
    return out({ id: message.id, result: { thread: { id: "thread-1" } } });
  }
  if (message.method === "turn/start") {
    currentTurn = "turn-" + (++turnCount);
    out({ id: message.id, result: { turn: { id: currentTurn } } });
    out({ id: 900, method: "item/tool/call", params: { threadId: "thread-1", turnId: currentTurn, callId: "call-1", namespace: null, tool: "lookup", arguments: { q: "x" } } });
    return;
  }
  if (message.id === 900 && message.result) {
    // 桥回传客户端工具结果：同一回合继续并完成（续跑不新开 turn/start）。
    const text = message.result.contentItems[0].text;
    return out({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: currentTurn, status: "completed", items: [{ type: "agentMessage", text: "SECOND_TURN_OK:" + text }] } } });
  }
});
`);
    const session = await openKeyruoCodexSession({
      binary: process.execPath,
      codexHome,
      workspace,
      apiKey: "sk-test-key",
      env: { ...process.env, FAKE_TOOLS_FILE: toolsFile },
      turnTimeoutMs: 15_000,
      dynamicTools: [{ name: "lookup", description: "Client lookup", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
      spawnProcess: ((command: string, _args: string[], options: object) => spawn(command, [fakeBinary], options as never)) as never,
    });
    try {
      const registered = JSON.parse(readFileSync(toolsFile, "utf8")) as Array<{ name?: string }>;
      assert.equal(registered.length, 1);
      assert.equal(registered[0].name, "lookup");
      // 客户端工具模式下绝不注册 read_file。
      assert.ok(!registered.some((tool) => tool.name === "read_file"));
      const first = await session.prompt("ask something");
      assert.equal(first.status, "clientTool");
      assert.equal(first.toolCalls.length, 1);
      assert.equal(first.toolCalls[0].tool, "lookup");
      assert.equal(first.toolCalls[0].callId, "call-1");
      assert.equal(first.toolCalls[0].clientSide, true);
      // 没回传结果时不能再开新回合（同一 app-server 回合必须续跑）。
      await assert.rejects(() => session.prompt("again"), KeyruoCodexError);
      // call id 不匹配必须拒绝，绝不喂给后端。
      await assert.rejects(() => session.continueWithToolResult("wrong-call", "r"), KeyruoCodexError);
      const second = await session.continueWithToolResult("call-1", "CLIENT_RESULT");
      assert.equal(second.status, "completed");
      assert.equal(second.text, "SECOND_TURN_OK:CLIENT_RESULT");
      // 回合完成后没有待处理调用，续跑调用要拒绝。
      await assert.rejects(() => session.continueWithToolResult("call-1", "r"), KeyruoCodexError);
    } finally {
      session.close();
    }
  });
});
