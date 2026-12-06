import { test } from "node:test";
import assert from "node:assert/strict";
import { SseFrameBuffer, streamFailureFrame } from "../src/gateway-stream.js";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array | null): string => bytes ? new TextDecoder().decode(bytes) : "";

for (const ending of ["\n", "\r", "\r\n"]) {
  test(`SSE 事件边界 ${JSON.stringify(ending)}：任意字节分块不改写完整事件`, () => {
    const text = `: keepalive${ending}${ending}data: {"choices":[{"delta":{"content":"中文🙂"}}]}${ending}${ending}data: [DONE]${ending}${ending}`;
    const bytes = encode(text);
    for (let split = 0; split <= bytes.byteLength; split++) {
      const frames = new SseFrameBuffer();
      const output: Uint8Array[] = [];
      for (const part of [bytes.subarray(0, split), bytes.subarray(split)]) {
        const result = frames.push(part);
        assert.equal(result.overflow, false);
        if (result.bytes) output.push(result.bytes);
      }
      const tail = frames.finish();
      if (tail) output.push(tail);
      assert.equal(Buffer.concat(output).toString("utf8"), text, `split=${split}`);
    }
  });
}

test("SSE 缓冲只扣留半帧，完整帧当次立即返回", () => {
  const frames = new SseFrameBuffer();
  const prefix = 'data: {"choices":[{"delta":{"content":"first"}}]}\n\n';
  const result = frames.push(encode(prefix + 'data: {"choices":['));
  assert.equal(decode(result.bytes), prefix);
  assert.equal(result.overflow, false);
  assert.equal(frames.finish(), null, "残缺 JSON 不能转发到客户端");
});

test("SSE 跨块 UTF-8 半字符不会泄漏到最终错误事件前", () => {
  const frames = new SseFrameBuffer();
  const prefix = encode('data: {"content":"');
  assert.equal(frames.push(prefix).bytes, null);
  assert.equal(frames.push(encode("🙂").subarray(0, 2)).bytes, null);
  assert.equal(frames.finish(), null);
  const error = streamFailureFrame("/v1/chat/completions", "upstream_stream_error");
  assert.ok(error);
  assert.doesNotMatch(decode(error), /�/);
  assert.doesNotThrow(() => JSON.parse(decode(error).slice(6).trim()));
});

test("SSE 最后一个合法 JSON 事件缺空行时补齐分隔符", () => {
  for (const text of ['data: {"choices":[{"finish_reason":"stop"}]}', 'data: [DONE]\r\n']) {
    const frames = new SseFrameBuffer();
    assert.equal(frames.push(encode(text)).bytes, null);
    assert.equal(decode(frames.finish()), text + "\n\n");
    assert.equal(frames.finish(), null);
  }
});

test("SSE 多行 data 在单字节读取下仍保持原始字节", () => {
  const text = 'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta",\r\ndata: "delta":"中文"}\r\n\r\n';
  const frames = new SseFrameBuffer();
  const output: Uint8Array[] = [];
  for (const byte of encode(text)) {
    const result = frames.push(new Uint8Array([byte]));
    assert.equal(result.overflow, false);
    if (result.bytes) output.push(result.bytes);
  }
  const tail = frames.finish();
  if (tail) output.push(tail);
  assert.equal(Buffer.concat(output).toString("utf8"), text);
});

test("SSE 上限按单事件计算，不累计完整答案的总长度", () => {
  const text = 'data: {"text":"ok"}\n\n';
  const frames = new SseFrameBuffer(32);
  const result = frames.push(encode(text.repeat(50)));
  assert.equal(result.overflow, false);
  assert.equal(decode(result.bytes), text.repeat(50));
  assert.equal(frames.finish(), null);
});

test("SSE 单事件超过上限：保留已完成前缀，丢弃超限半帧", () => {
  const prefix = 'data: {"text":"ok"}\n\n';
  for (const chunks of [
    [prefix + 'data: {"text":"' + "x".repeat(64)],
    [prefix + 'data: {"text":"', "x".repeat(64)],
  ]) {
    const frames = new SseFrameBuffer(32);
    let output = "";
    let overflow = false;
    for (const chunk of chunks) {
      const result = frames.push(encode(chunk));
      output += decode(result.bytes);
      overflow ||= result.overflow;
    }
    assert.equal(output, prefix);
    assert.equal(overflow, true);
    assert.equal(frames.finish(), null);
  }
});

for (const endpoint of ["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1beta/models/gemini:streamGenerateContent"]) {
  test(`SSE 错误帧 ${endpoint}：协议可解析且不含成功终止帧`, () => {
    for (const code of ["upstream_stream_error", "upstream_stream_incomplete", "upstream_stream_frame_too_large"] as const) {
      const text = decode(streamFailureFrame(endpoint, code));
      assert.ok(text.endsWith("\n\n"));
      assert.doesNotMatch(text, /\[DONE\]|response\.completed|message_stop/);
      const data = text.split("\n").find((line) => line.startsWith("data: "));
      assert.ok(data);
      const value = JSON.parse(data.slice(6));
      assert.match(value.message ?? value.error.message, /incomplete/);
      if (endpoint === "/v1/responses") {
        assert.equal(value.type, "error");
        assert.equal(value.code, code);
        assert.equal(value.param, null);
        assert.match(text, /^event: error\n/);
      } else if (endpoint === "/v1/messages") {
        assert.equal(value.type, "error");
        assert.equal(value.error.type, "api_error");
        assert.match(text, /^event: error\n/);
      } else if (endpoint.startsWith("/v1beta")) {
        assert.equal(value.error.code, 502);
        assert.equal(value.error.status, "UNAVAILABLE");
      } else {
        assert.equal(value.error.code, code);
      }
    }
  });
}

test("超长注释不占数据帧缓存，半行注释与失败事件明确分隔", () => {
  const frames = new SseFrameBuffer(32);
  const comment = ": " + "x".repeat(256);
  const result = frames.push(encode(comment));
  assert.equal(result.overflow, false);
  assert.equal(decode(result.bytes), comment);
  assert.equal(frames.finish(), null);
  assert.equal(decode(frames.failureSeparator()), "\n\n");
  const resumed = new SseFrameBuffer(32);
  assert.equal(decode(resumed.push(encode(": comment\r\n\r\n")).bytes), ": comment\r\n\r\n");
  assert.equal(resumed.failureSeparator(), null);
});

test("单个完整超限事件也不能绕过缓存上限", () => {
  const frames = new SseFrameBuffer(32);
  const result = frames.push(encode('data: {"value":"' + "x".repeat(128) + '"}\n\n'));
  assert.equal(result.overflow, true);
  assert.equal(result.bytes, null);
  assert.equal(frames.finish(), null);
});

test("Responses 合成错误采用调用方提供的递增序号", () => {
  const text = decode(streamFailureFrame("/v1/responses", "upstream_stream_error", 13));
  const data = text.split("\n").find((line) => line.startsWith("data: "))!;
  assert.equal(JSON.parse(data.slice(6)).sequence_number, 13);
});

test("不向未知端点或普通 JSON 协议注入 SSE", () => {
  assert.equal(streamFailureFrame("/v1/images/generations", "upstream_stream_error"), null);
  assert.equal(streamFailureFrame("/v1/unknown", "upstream_stream_incomplete"), null);
});
