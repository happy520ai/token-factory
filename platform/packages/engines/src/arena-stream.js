// 恢复说明（2026-12-06）：原 arena-stream.ts 随未跟踪文件误删、无 git 副本，
// 本文件由 apps/server/dist/server.cjs（2026-12-05 14:46 构建）内模块切片还原为 JS，
// 行为与 Dec 5 构建一致；如需恢复 TS 原文请从其他副本或重新实现。
var ArenaStreamError = class extends Error {
  constructor(detail) {
    super(`Arena stream: ${detail}`);
    this.name = "ArenaStreamError";
  }
};
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parseFrame(line, lineNumber) {
  const match = /^([ab])([0-9a-z]):(.*)$/.exec(line);
  if (!match) throw new ArenaStreamError(`invalid frame prefix at line ${lineNumber}`);
  const channel = match[1];
  const code = match[2];
  let payload;
  try {
    payload = JSON.parse(match[3]);
  } catch {
    throw new ArenaStreamError(`invalid JSON at line ${lineNumber}`);
  }
  switch (code) {
    case "0":
      if (typeof payload === "string") return { channel, type: "text", text: payload };
      break;
    case "2":
      if (Array.isArray(payload)) return { channel, type: "data", data: payload };
      break;
    case "9":
      if (isRecord(payload) && typeof payload.toolCallId === "string" && typeof payload.toolName === "string" && Object.hasOwn(payload, "args")) {
        return { channel, type: "tool-call", toolCallId: payload.toolCallId, toolName: payload.toolName, args: payload.args };
      }
      break;
    case "a":
      if (isRecord(payload) && typeof payload.toolCallId === "string" && Object.hasOwn(payload, "result")) {
        return { channel, type: "tool-result", toolCallId: payload.toolCallId, result: payload.result };
      }
      break;
    case "d":
      if (isRecord(payload) && typeof payload.finishReason === "string" && payload.finishReason) {
        return { channel, type: "finish", finishReason: payload.finishReason, metadata: payload };
      }
      break;
    default:
      return { channel, type: "unknown", code, payload };
  }
  throw new ArenaStreamError(`invalid payload for code ${code} at line ${lineNumber}`);
}
async function* parseArenaStream(chunks, options2 = {}) {
  const maxLineLength = options2.maxLineLength ?? 1048576;
  if (!Number.isSafeInteger(maxLineLength) || maxLineLength < 1) {
    throw new ArenaStreamError("maxLineLength must be a positive safe integer");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const seen = /* @__PURE__ */ new Set();
  const finished = /* @__PURE__ */ new Set();
  let buffer = "";
  let lineNumber = 0;
  function decode(chunk) {
    try {
      return chunk === void 0 ? decoder.decode() : decoder.decode(chunk, { stream: true });
    } catch {
      throw new ArenaStreamError("invalid UTF-8");
    }
  }
  function readLine(line) {
    lineNumber++;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.length > maxLineLength) throw new ArenaStreamError(`frame exceeds maxLineLength at line ${lineNumber}`);
    if (!line.trim()) return void 0;
    const frame = parseFrame(line, lineNumber);
    seen.add(frame.channel);
    if (finished.has(frame.channel) && frame.type !== "data" && frame.type !== "unknown") {
      throw new ArenaStreamError(`frame after finish on channel ${frame.channel} at line ${lineNumber}`);
    }
    if (frame.type === "finish") finished.add(frame.channel);
    return frame;
  }
  for await (const chunk of chunks) {
    buffer += decode(chunk);
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const frame = readLine(line);
      if (frame) yield frame;
    }
    const length = buffer.length - (buffer.endsWith("\r") ? 1 : 0);
    if (length > maxLineLength) throw new ArenaStreamError("frame exceeds maxLineLength");
  }
  buffer += decode();
  if (buffer) {
    const frame = readLine(buffer);
    if (frame) yield frame;
  }
  if (!seen.size) throw new ArenaStreamError("empty stream");
  for (const channel of seen) {
    if (!finished.has(channel)) throw new ArenaStreamError(`missing finish on channel ${channel}`);
  }
}

export { ArenaStreamError, parseArenaStream };
