import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ARENA_MAX_PROMPT_CHARS,
  arenaEventType,
  arenaSafeError,
  buildArenaRequestBody,
  ConsentGate,
  describeArenaEvent,
  isToolEvent,
  isUuid,
  normalizeArenaResult,
  parseBrowserRelayStatus,
  parseCx,
  summarizeCapabilities,
  validateArenaDraft,
  type ArenaDraft,
} from "../src/arena-support.js";

const UUID_A = "11111111-2222-3333-4444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const UUID_C = "12345678-1234-1234-1234-123456789012";
const UUID_D = "abcdefab-cdef-abcd-efab-cdefabcdefab";

function draft(overrides: Partial<ArenaDraft> = {}): ArenaDraft {
  return {
    platformToken: "platform-token",
    conversationId: UUID_A,
    userMessageId: UUID_B,
    modelAMessageId: UUID_C,
    modelBMessageId: UUID_D,
    userContent: "hello",
    cookie: "session=abc",
    cx: '{"k":"v"}',
    recaptchaV3Token: "recaptcha",
    ...overrides,
  };
}

test("isUuid: 只认标准 8-4-4-4-12 形状，允许首尾空白", () => {
  assert.equal(isUuid(UUID_A), true);
  assert.equal(isUuid(`  ${UUID_A}  `), true);
  assert.equal(isUuid(UUID_A.toUpperCase()), true);
  for (const value of ["", "not-a-uuid", UUID_A.slice(0, -1), `${UUID_A}x`, "1-2-3-4-5"]) {
    assert.equal(isUuid(value), false, value);
  }
});

test("parseCx: 能解析成对象就返回对象，否则原样保留用户输入", () => {
  assert.deepEqual(parseCx('{"a":1}'), { a: 1 });
  assert.deepEqual(parseCx("[1,2]"), [1, 2]);
  assert.equal(parseCx(""), "");
  assert.equal(parseCx("   "), "");
  // 裸字符串与非法 JSON 都作为 opaque 文本原样发送（含引号）。
  assert.equal(parseCx("opaque-token"), "opaque-token");
  assert.equal(parseCx('"quoted"'), '"quoted"');
  assert.equal(parseCx("{broken"), "{broken");
});

test("validateArenaDraft: 直连模式完整填写时无错误", () => {
  assert.deepEqual(validateArenaDraft(draft(), true), []);
});

test("validateArenaDraft: 缺少平台 Token 与副作用授权都要报错", () => {
  const errors = validateArenaDraft(draft({ platformToken: "   " }), false);
  assert.ok(errors.some((error) => error.includes("平台 Token")));
  assert.ok(errors.some((error) => error.includes("本次允许副作用")));
});

test("validateArenaDraft: 四个 ID 必须是 UUID 且互不相同", () => {
  const badShape = validateArenaDraft(draft({ conversationId: "nope" }), true);
  assert.ok(badShape.some((error) => error.includes("会话 ID")));

  const duplicate = validateArenaDraft(draft({ modelAMessageId: UUID_A }), true);
  assert.ok(duplicate.some((error) => error.includes("四个 ID 必须互不相同")));

  // 大小写不同也算重复。
  const caseDup = validateArenaDraft(draft({ modelAMessageId: UUID_A.toUpperCase() }), true);
  assert.ok(caseDup.some((error) => error.includes("四个 ID 必须互不相同")));
});

test("validateArenaDraft: 直连必需材料缺失都要报错", () => {
  const errors = validateArenaDraft(
    draft({ userContent: " ", cookie: "", cx: "", recaptchaV3Token: "" }),
    true,
  );
  for (const keyword of ["用户提示词不能为空", "站点 Cookie", "cx", "reCAPTCHA v3 Token"]) {
    assert.ok(errors.some((error) => error.includes(keyword)), keyword);
  }
});

test("validateArenaDraft: 浏览器模式不要求 ID/Cookie/cx/验证码，但仍要提示词与授权", () => {
  const minimal = validateArenaDraft(
    draft({ conversationId: "", userMessageId: "", modelAMessageId: "", modelBMessageId: "", cookie: "", cx: "", recaptchaV3Token: "" }),
    true,
    "browser",
  );
  assert.deepEqual(minimal, []);

  const errors = validateArenaDraft(draft({ userContent: "" }), false, "browser");
  assert.ok(errors.some((error) => error.includes("用户提示词不能为空")));
  assert.ok(errors.some((error) => error.includes("本次允许副作用")));
});

test("validateArenaDraft: 浏览器模式本地拦截超长提示词", () => {
  const oversized = "x".repeat(ARENA_MAX_PROMPT_CHARS + 1);
  const errors = validateArenaDraft(draft({ userContent: oversized }), true, "browser");
  assert.ok(errors.some((error) => error.includes(`${ARENA_MAX_PROMPT_CHARS} 字符`)));
  // 边界值本身放行。
  const atLimit = "x".repeat(ARENA_MAX_PROMPT_CHARS);
  assert.deepEqual(validateArenaDraft(draft({ userContent: atLimit }), true, "browser"), []);
});

test("validateArenaDraft: 直连模式不做本地长度拦截，交给上游判定", () => {
  // 直连走的是网关的 Arena 客户端，长度上限由上游负责；这里只记录现状，
  // 避免有人误以为两种模式口径一致。
  const oversized = "x".repeat(ARENA_MAX_PROMPT_CHARS + 1);
  assert.deepEqual(validateArenaDraft(draft({ userContent: oversized }), true, "direct"), []);
});

test("buildArenaRequestBody: 直连模式带全部会话材料，副作用固定 true、stream 固定 false", () => {
  const body = buildArenaRequestBody(draft(), "direct");
  assert.equal(body.id, UUID_A);
  assert.equal(body.userMessageId, UUID_B);
  assert.equal(body.modelAMessageId, UUID_C);
  assert.equal(body.modelBMessageId, UUID_D);
  assert.deepEqual(body.userMessage, { content: "hello" });
  assert.deepEqual(body.session, { cookie: "session=abc", cx: { k: "v" }, recaptchaV3Token: "recaptcha" });
  assert.equal(body.allowSideEffects, true);
  assert.equal(body.stream, false);
});

test("buildArenaRequestBody: 浏览器模式不携带任何会话材料或平台 Token", () => {
  const body = buildArenaRequestBody(draft(), "browser");
  assert.deepEqual(body, {
    transport: "browser",
    allowSideEffects: true,
    userMessage: { content: "hello" },
    stream: false,
  });
  const serialized = JSON.stringify(body);
  for (const secret of ["platform-token", "session=abc", "recaptcha", UUID_A]) {
    assert.equal(serialized.includes(secret), false, `浏览器模式不得带 ${secret}`);
  }
});

test("parseBrowserRelayStatus: 按 submitted > pending > connected 推导状态", () => {
  const base = { connected: true, pending: false, submitted: false, expiresAt: null };
  assert.equal(parseBrowserRelayStatus({ ...base, submitted: true, pending: true }), "confirmed");
  assert.equal(parseBrowserRelayStatus({ ...base, pending: true }), "waiting");
  assert.equal(parseBrowserRelayStatus(base), "idle");
  assert.equal(parseBrowserRelayStatus({ ...base, connected: false }), "disconnected");
});

test("parseBrowserRelayStatus: 形状不合法一律 unknown，不推断为已连接", () => {
  for (const raw of [null, undefined, "connected", [], { connected: "yes", pending: false, submitted: false },
    { connected: true, pending: false, submitted: false, expiresAt: "soon" }]) {
    assert.equal(parseBrowserRelayStatus(raw), "unknown", JSON.stringify(raw));
  }
});

test("ConsentGate: 一次授权只能用一次", () => {
  const gate = new ConsentGate();
  assert.equal(gate.isGranted, false);
  assert.equal(gate.consume(), false);

  gate.grant(true);
  assert.equal(gate.isGranted, true);
  assert.equal(gate.consume(), true);
  assert.equal(gate.isGranted, false);
  assert.equal(gate.consume(), false);

  gate.grant(true);
  gate.grant(false);
  assert.equal(gate.consume(), false, "取消勾选后不可消费");
});

test("arenaSafeError: 只取服务端文案，缺失时退回 HTTP 码", () => {
  assert.equal(arenaSafeError({ error: "  出错了  " }, 400), "出错了");
  assert.equal(arenaSafeError({ error: { message: "嵌套原因" } }, 400), "嵌套原因");
  assert.equal(arenaSafeError({ message: "顶层原因" }, 500), "顶层原因");
  assert.equal(arenaSafeError(null, 401), "HTTP 401");
  assert.equal(arenaSafeError({ error: { code: "x" } }, 422), "HTTP 422");
  assert.equal(arenaSafeError({ error: "   " }, 503), "HTTP 503");
});

test("normalizeArenaResult: 缺失字段不猜测模型身份，给占位文案", () => {
  const view = normalizeArenaResult(undefined);
  assert.equal(view.id, "");
  assert.equal(view.a.text, "");
  assert.equal(view.a.finishReason, "未提供");
  assert.equal(view.a.metadata, null);
  assert.deepEqual(view.events, []);

  const filled = normalizeArenaResult({
    id: "resp-1",
    channels: { a: { text: "A 文本", finishReason: "stop", metadata: { m: 1 } }, b: { text: "B 文本" } },
    events: [{ type: "x" }],
  });
  assert.equal(filled.id, "resp-1");
  assert.equal(filled.a.text, "A 文本");
  assert.equal(filled.b.finishReason, "未提供");
  assert.equal(filled.events.length, 1);
});

test("arenaEventType / isToolEvent: 识别工具事件但不执行", () => {
  assert.equal(arenaEventType({ type: "tool_call" }), "tool_call");
  assert.equal(arenaEventType({ kind: "delta" }), "delta");
  assert.equal(arenaEventType({ event: "stop" }), "stop");
  assert.equal(arenaEventType({}), "event");
  assert.equal(arenaEventType(null), "event");

  assert.equal(isToolEvent({ type: "tool_call" }), true);
  assert.equal(isToolEvent({ type: "function_call_output" }), true);
  assert.equal(isToolEvent({ type: "output_text.delta" }), false);
  assert.equal(isToolEvent(null), false);
});

test("describeArenaEvent: 字符串原样返回，对象转 JSON，循环引用给占位", () => {
  assert.equal(describeArenaEvent("plain"), "plain");
  assert.equal(describeArenaEvent({ a: 1 }), '{"a":1}');
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(describeArenaEvent(circular), "[无法序列化的事件]");
});

test("summarizeCapabilities: 空响应给明确占位，其余格式化 JSON", () => {
  assert.equal(summarizeCapabilities(null), "(空响应)");
  assert.equal(summarizeCapabilities(undefined), "(空响应)");
  assert.equal(summarizeCapabilities({ ok: true }), '{\n  "ok": true\n}');
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.equal(summarizeCapabilities(circular), "[object Object]");
});
