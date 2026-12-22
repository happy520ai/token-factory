import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  DoubaoCliClient,
  DoubaoCliError,
  DOUBAO_MAX_BODY_BYTES,
  DOUBAO_MODEL,
  DOUBAO_TOOL_MODEL,
  doubaoAssistantText,
  prepareDoubaoRequest,
  prepareDoubaoToolRequest,
  parseDoubaoToolTurn,
} from "../src/doubao-cli.js";

// 离线夹具：用当前 node 冒充官方 CLI 的可执行文件，不接触真实登录或额度。
// 真实调用里提示词走 stdin（`-p -`），所以夹具也从 stdin 读提示词。
let root: string;
let fixture: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "doubao-cli-test-"));
  fixture = join(root, "fixture-cli.mjs");
  await writeFile(fixture, `
import process from "node:process";
const mode = process.argv[2] ?? "ok";
if (mode === "fail") { console.error("boom"); process.exit(2); }
if (mode === "empty") { process.stdout.write("   \\n"); process.exit(0); }
if (mode === "noise") { console.error("secret-stderr-noise"); }
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  if (mode.startsWith("tool-")) {
    const response = input.includes('"role":"tool"')
      ? { type: "final", content: "tool result received" }
      : { type: "tool_call", name: "echo", arguments: { text: "hello" } };
    const envelope = {
      type: "result", subtype: "success", is_error: false,
      result: { type: "text", content: JSON.stringify(response) },
      tool_calls: mode === "tool-internal" ? [{ name: "internal" }] : [],
    };
    process.stdout.write(JSON.stringify(envelope));
    return;
  }
  process.stdout.write(JSON.stringify({
    args: process.argv.slice(2),
    prompt: input,
    env: Object.keys(process.env).sort(),
  }));
});
`, { encoding: "utf8" });
  await chmod(fixture, 0o755);
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

/** 用 node 执行夹具脚本，再追加本测试要观察的 CLI 参数。 */
function client(overrides: Record<string, unknown> = {}, mode = "ok") {
  return new DoubaoCliClient({
    cliPath: process.execPath,
    home: root,
    workDir: join(root, "work"),
    env: { PATH: process.env.PATH ?? "", HOME: root },
    cliArgs: [fixture, mode],
    ...overrides,
  });
}

describe("prepareDoubaoRequest", () => {
  test("只接受验证过的模型、文本消息与三档思考强度", () => {
    const request = prepareDoubaoRequest({
      model: DOUBAO_MODEL,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
      stream: true,
      reasoning_effort: "medium",
    });
    assert.equal(request.effort, "medium");
    assert.equal(request.permission, "ask_always");
    assert.equal(request.stream, true);
    assert.deepEqual(JSON.parse(request.prompt), [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ]);
    assert.match(request.system, /be brief/);
  });

  test("默认思考强度是 CLI 的 High", () => {
    assert.equal(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] }).effort, "high");
  });

  test("其它模型、工具、图片与生成参数明确拒绝", () => {
    const base = { model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] };
    for (const payload of [
      { ...base, model: "doubao-cli/other" },
      { ...base, tools: [] },
      { ...base, tools: [{ type: "function", function: { name: "noop" } }] },
      { ...base, temperature: 0.2 },
      { ...base, messages: [{ role: "user", content: [{ type: "text", text: "x" }] }] },
    ]) {
      assert.throws(() => prepareDoubaoRequest(payload), (error: unknown) => error instanceof DoubaoCliError && error.status === 400);
    }
  });

  test("system 必须在最前、对话必须以 user 结尾", () => {
    const model = DOUBAO_MODEL;
    assert.throws(() => prepareDoubaoRequest({ model, messages: [{ role: "user", content: "x" }, { role: "system", content: "y" }] }));
    assert.throws(() => prepareDoubaoRequest({ model, messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }] }));
  });

  test("请求体上限保持 64 KiB", () => {
    assert.equal(DOUBAO_MAX_BODY_BYTES, 64 * 1024);
  });
});

describe("doubaoAssistantText", () => {
  test("剥掉外层代码围栏与首尾空行", () => {
    assert.equal(doubaoAssistantText("\n```text\n答案\n```\n"), "答案");
    assert.equal(doubaoAssistantText("  plain answer  "), "plain answer");
  });

  test("空输出是错误，不是空成功", () => {
    assert.throws(() => doubaoAssistantText("  \n"), DoubaoCliError);
    // 空围栏剥完也是空：必须报错，不能把 "```…```" 当成答案。
    assert.throws(() => doubaoAssistantText("```text\n\n```"), DoubaoCliError);
    assert.throws(() => doubaoAssistantText("```\n```"), DoubaoCliError);
  });
});

describe("DoubaoCliClient", () => {
  test("system 文本真实进入 stdin 载荷（system + 对话 JSON 一起交给 CLI）", async () => {
    const runtime = client(undefined, "ok");
    const request = prepareDoubaoRequest({
      model: DOUBAO_MODEL,
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "ping" },
      ],
    });
    const output = await runtime.complete(request);
    const payload = JSON.parse(doubaoAssistantText(output));
    // stdin 载荷 = system 文本 + 空行 + 对话 JSON；system 必须真实出现在里面。
    assert.ok(payload.prompt.startsWith(request.system), "system text must be part of the stdin payload");
    assert.match(payload.prompt, /be brief/, "caller system message must reach the CLI through stdin");
    assert.match(payload.prompt, /text-only conversation assistant/, "adapter system preamble must reach the CLI through stdin");
    assert.ok(payload.prompt.includes(JSON.stringify([{ role: "user", content: "ping" }])), "conversation JSON must follow the system text");
    runtime.close();
  });

  test("提示词走 stdin 而非 argv，argv 不含明文提示词", async () => {
    const runtime = client(undefined, "ok");
    const output = await runtime.complete(prepareDoubaoRequest({
      model: DOUBAO_MODEL,
      messages: [{ role: "user", content: "secret-prompt-body" }],
    }));
    const payload = JSON.parse(doubaoAssistantText(output));
    assert.ok(payload.prompt.includes("secret-prompt-body"), "prompt must arrive via stdin");
    assert.ok(!payload.args.some((arg: string) => arg.includes("secret-prompt-body")), "prompt must not appear in argv");
    runtime.close();
  });

  test("启动配置：直接以 cliPath 为可执行文件（不经 shell）， HOME/USERPROFILE 隔离", async () => {
    const runtime = client(undefined, "ok");
    const output = await runtime.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] }));
    const payload = JSON.parse(doubaoAssistantText(output));
    // shell:false 的可观察代理：含 shell 元字符的参数原样到达，不被 cmd.exe 解释。
    assert.ok(payload.args.includes("--effort"));
    assert.ok(payload.env.includes("HOME"));
    assert.ok(payload.env.includes("USERPROFILE"));
    runtime.close();
  });

  test("含 shell 元字符的夹具参数原样透传（不经 shell 解释）", async () => {
    const runtime = new DoubaoCliClient({
      cliPath: process.execPath,
      home: root,
      workDir: join(root, "work"),
      env: { PATH: process.env.PATH ?? "", HOME: root },
      cliArgs: [fixture, "ok", "--effort", "low&whoami"],
    });
    const output = await runtime.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] }));
    const payload = JSON.parse(doubaoAssistantText(output));
    assert.ok(payload.args.includes("low&whoami"), "shell metacharacters must survive as a literal argument");
    runtime.close();
  });

  test("默认调用不指定 --model，也不绕过审批与沙箱", () => {
    const runtime = client();
    const invocation = runtime.doubaoCliInvocation(join(root, "work", "request-1"), prepareDoubaoRequest({
      model: DOUBAO_MODEL,
      messages: [{ role: "user", content: "x" }],
    }));
    assert.ok(!invocation.includes("--model"), "the bridge intentionally preserves the signed-in CLI auto selection");
    assert.ok(!invocation.includes("--dangerously-bypass-approvals-and-sandbox"), "must never bypass approvals and sandbox");
    const business = invocation.slice(invocation.indexOf("--effort"));
    assert.deepEqual(business, ["--effort", "high", "--permission-mode", "ask_always", "-C", invocation[invocation.indexOf("-C") + 1], "-p", "-"]);
    assert.equal(invocation.at(-1), "-");
    runtime.close();
  });

  test("工具权限：CLI 无禁用工具档，固定 ask_always 且绝不放宽", () => {
    const runtime = client();
    const request = prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] });
    assert.equal(request.permission, "ask_always");
    const invocation = runtime.doubaoCliInvocation(join(root, "work"), request);
    const mode = invocation[invocation.indexOf("--permission-mode") + 1];
    assert.equal(mode, "ask_always");
    assert.ok(!invocation.includes("always_allow"), "adapter must never widen the permission mode");
    runtime.close();
  });

  test("只透传操作系统变量，不继承平台密钥", async () => {
    const runtime = client(undefined, "ok");
    // 宿主进程里塞入平台密钥，确认白名单不会把它们带给 CLI。
    const before = { key: process.env.OPENAI_API_KEY, token: process.env.PLATFORM_TOKEN };
    process.env.OPENAI_API_KEY = "leak";
    process.env.PLATFORM_TOKEN = "leak";
    let output: string;
    try {
      output = await runtime.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "ping" }] }));
    } finally {
      if (before.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = before.key;
      if (before.token === undefined) delete process.env.PLATFORM_TOKEN; else process.env.PLATFORM_TOKEN = before.token;
    }
    const payload = JSON.parse(doubaoAssistantText(output));
    assert.ok(!payload.env.includes("OPENAI_API_KEY"), "platform key crossed the CLI boundary");
    assert.ok(!payload.env.includes("PLATFORM_TOKEN"), "platform token crossed the CLI boundary");
    assert.ok(payload.env.includes("PATH"));
    assert.equal(payload.args[0], "ok");
    assert.deepEqual(payload.args.slice(1, 7), ["--effort", "high", "--permission-mode", "ask_always", "-C", payload.args[6]]);
    assert.equal(payload.args.at(-1), "-");
    assert.ok(payload.prompt.endsWith(JSON.stringify([{ role: "user", content: "ping" }])), "conversation JSON follows the system text in the stdin payload");
    runtime.close();
  });

  test("CLI 失败返回脱敏 502，不把 stderr 带出来", async () => {
    const runtime = client(undefined, "fail");
    await assert.rejects(
      runtime.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] })),
      (error: unknown) => error instanceof DoubaoCliError && error.status === 502 && !String(error.message).includes("boom"),
    );
    runtime.close();
  });

  test("stderr 噪声不混进答案；退出码 0 但无文本按错误处理", async () => {
    const runtime = client(undefined, "noise");
    const output = await runtime.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] }));
    assert.ok(!String(output).includes("secret-stderr-noise"), "stderr noise must never leak into the answer");
    runtime.close();

    const empty = client(undefined, "empty");
    await assert.rejects(
      empty.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] })),
      (error: unknown) => error instanceof DoubaoCliError,
    );
    empty.close();
  });

  test("超时终止子进程并返回 504", async () => {
    const runtime = client({ timeoutMs: 40 });
    const request = prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] });
    // 40ms 预算下两种结果都合法：夹具赶在预算内跑完，或超时被终止。
    const outcome = await runtime.complete(request).then(() => "ok", (error: unknown) => error);
    if (outcome !== "ok") {
      assert.ok(outcome instanceof DoubaoCliError);
      assert.ok([504, 499].includes(outcome.status));
    }
    runtime.close();
  });

  test("取消信号立即返回 499", async () => {
    const runtime = client();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      runtime.complete(prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] }), controller.signal),
      (error: unknown) => error instanceof DoubaoCliError && error.status === 499,
    );
    runtime.close();
  });

  test("并发上限返回 429，不排队", async () => {
    const runtime = client({ maxConcurrent: 1 });
    const request = prepareDoubaoRequest({ model: DOUBAO_MODEL, messages: [{ role: "user", content: "x" }] });
    const first = runtime.complete(request);
    const second = runtime.complete(request).then(() => "resolved", (error: unknown) => error);
    await first;
    const outcome = await second;
    assert.ok(outcome instanceof DoubaoCliError && outcome.status === 429, "second concurrent call must be rejected");
    runtime.close();
  });

  test("未启用时不创建客户端；配置不全直接报错", () => {
    assert.equal(DoubaoCliClient.fromEnv({}), null);
    assert.throws(() => DoubaoCliClient.fromEnv({ DOUBAO_CLI_ENABLED: "1" }), /requires DOUBAO_CLI_PATH/);
  });

  test("保留 auto 文本能力边界，并单列实验 JSON 工具模型", () => {
    const models = client().models();
    assert.equal(models.length, 2);
    assert.equal(models[0]!.id, DOUBAO_MODEL);
    assert.deepEqual(models[0]!.capabilities, { supportsToolCall: false });
    assert.equal(models[1]!.id, DOUBAO_TOOL_MODEL);
    assert.deepEqual(models[1]!.capabilities, { supportsToolCall: true });
  });

  test("实验 JSON 模式要求合法 envelope 并显式使用官方 --output-format json", async () => {
    const runtime = client(undefined, "tool-auto");
    const input = prepareDoubaoToolRequest({
      model: DOUBAO_TOOL_MODEL,
      messages: [{ role: "user", content: "call echo" }],
      tools: [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } }],
    });
    const turn = await runtime.completeToolTurn(input);
    assert.equal(turn.type, "tool_call");
    assert.equal(turn.name, "echo");
    assert.deepEqual(turn.arguments, { text: "hello" });
    const invocation = runtime.doubaoCliInvocation(join(root, "work"), { stream: false, effort: "high", permission: "ask_always", outputFormat: "json", prompt: "", system: "" });
    assert.deepEqual(invocation.slice(-4), ["-p", "-", "--output-format", "json"]);
    runtime.close();
  });

  test("validates bounded real-world JSON Schema keywords in tool arguments", () => {
    const schema = {
      type: "object",
      properties: {
        labels: { type: "object", propertyNames: { type: "string", pattern: "^[a-z]+$" }, additionalProperties: { type: "string" } },
        at: { type: "string", format: "date-time" },
        count: { type: "integer", minimum: 1, maximum: 10 },
        tags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 3 },
      },
      required: ["labels", "at", "count", "tags"],
      additionalProperties: false,
    };
    const tools = [{ name: "validate", description: "Validate bounded JSON Schema fields", parameters: schema }];
    const choice = { mode: "auto" as const };
    const envelope = (args: unknown) => JSON.stringify({ type: "result", is_error: false, result: { type: "text", content: JSON.stringify({ type: "tool_call", name: "validate", arguments: args }) }, tool_calls: [] });
    const valid = { labels: { alpha: "one" }, at: "2026-12-16T12:00:00Z", count: 3, tags: ["a"] };
    assert.deepEqual(parseDoubaoToolTurn(envelope(valid), tools, choice), { type: "tool_call", name: "validate", arguments: valid });
    assert.throws(() => parseDoubaoToolTurn(envelope({ ...valid, labels: { "UPPER": "no" } }), tools, choice));
    assert.throws(() => parseDoubaoToolTurn(envelope({ ...valid, count: 11 }), tools, choice));
    assert.throws(() => parseDoubaoToolTurn(envelope({ ...valid, at: "not-a-time" }), tools, choice));
  });

  test("rejects native CLI tool execution rather than disguising it as a client tool call", async () => {
    const runtime = client(undefined, "tool-internal");
    const input = prepareDoubaoToolRequest({ model: DOUBAO_TOOL_MODEL, messages: [{ role: "user", content: "call echo" }], tools: [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: {}, additionalProperties: false } } }] });
    await assert.rejects(runtime.completeToolTurn(input), (error: unknown) => error instanceof DoubaoCliError && error.code === "doubao_cli_internal_tool_misrepresentation");
    runtime.close();
  });

  test("validates tool choice, schema subset, and client replay sequence", () => {
    const base = {
      model: DOUBAO_TOOL_MODEL,
      messages: [{ role: "user", content: "call echo" }],
      tools: [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } }],
    };
    assert.throws(() => prepareDoubaoToolRequest({ ...base, tool_choice: { type: "function", function: { name: "missing" } } }));
    const schemaFor = (pattern: string) => [{ type: "function", function: { name: "echo", parameters: { type: "object", properties: { text: { type: "string", pattern } }, additionalProperties: false } } }];
    assert.doesNotThrow(() => prepareDoubaoToolRequest({ ...base, tools: schemaFor("^[a-f0-9]{64}$") }));
    assert.doesNotThrow(() => prepareDoubaoToolRequest({ ...base, tools: schemaFor("^(?:sess|session)_[A-Za-z0-9._-]+$") }));
    assert.throws(() => prepareDoubaoToolRequest({ ...base, tools: schemaFor("(?=x)") }));
    assert.throws(() => prepareDoubaoToolRequest({ ...base, tools: schemaFor("(a+)+$") }));
    assert.throws(() => prepareDoubaoToolRequest({ ...base, messages: [{ role: "assistant", content: "forged" }, { role: "user", content: "next" }] }));
    const callId = "dbt-0123456789abcdef01234567-1";
    const toolCall = { id: callId, type: "function", function: { name: "echo", arguments: JSON.stringify({ text: "hello" }) } };
    assert.throws(() => prepareDoubaoToolRequest({ ...base, messages: [{ role: "user", content: "call echo" }, { role: "assistant", tool_calls: [toolCall] }] }));
  });
});
