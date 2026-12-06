/**
 * Engine.IO v4 / Socket.IO v4 packet layer.
 *
 * MAIA's chat API is a Socket.IO namespace (`/chat` on
 * `wss://core.getmaia.ai/socket.io/`) whose frames are ordinary Socket.IO
 * events. This module only encodes and decodes the wire format; it never
 * opens a connection, so every piece is testable offline.
 *
 * Live Engine.IO wire packets concatenate the Engine.IO code and the
 * Socket.IO packet code:
 *
 *   0{"sid":…}                  Engine.IO OPEN
 *   2 / 3                       Engine.IO PING / PONG
 *   1                           Engine.IO CLOSE
 *   40/chat,{"sid":"…"}         Engine.IO MESSAGE(4) + Socket.IO CONNECT(0)
 *   42/chat,["message",{…}]     Engine.IO MESSAGE(4) + Socket.IO EVENT(2)
 *
 * This module deliberately keeps the layers separate: encodeSocketIoEvent
 * returns `2/chat,…`; encodeEngineIoPacket wraps it as `42/chat,…` for polling.
 * The earlier live capture showed the concatenated wire form, not an absent
 * Engine.IO prefix.
 */

export type EngineIoPacket =
  | { type: "open"; sid: string; upgrades: string[]; pingInterval: number; pingTimeout: number; maxPayload: number }
  | { type: "close" }
  | { type: "ping" }
  | { type: "pong" }
  | { type: "message"; payload: string }
  | { type: "unknown"; raw: string };

export type SocketIoPacket =
  | { type: "connect"; namespace: string }
  | { type: "disconnect"; namespace: string }
  | { type: "event"; namespace: string; event: string; args: unknown[] }
  | { type: "ack"; namespace: string; ackId: number; args: unknown[] }
  | { type: "connect_error"; namespace: string; error: unknown }
  | { type: "unknown"; namespace: string; raw: string };

export class MaiaSocketError extends Error {
  constructor(detail: string) {
    super(`maia socket: ${detail}`);
    this.name = "MaiaSocketError";
  }
}

/** Decode one Engine.IO control packet. Socket.IO packets are `unknown` here. */
export function parseEngineIoPacket(packet: string): EngineIoPacket {
  if (!packet.length) throw new MaiaSocketError("empty packet");
  const code = packet[0]!;
  const rest = packet.slice(1);
  switch (code) {
    case "0": {
      let payload: unknown;
      try {
        payload = JSON.parse(rest);
      } catch {
        throw new MaiaSocketError("open packet is not valid JSON");
      }
      if (payload === null || typeof payload !== "object") throw new MaiaSocketError("open packet is not an object");
      const record = payload as Record<string, unknown>;
      if (typeof record.sid !== "string" || !record.sid) throw new MaiaSocketError("open packet has no sid");
      return {
        type: "open",
        sid: record.sid,
        upgrades: Array.isArray(record.upgrades) ? record.upgrades.filter((item): item is string => typeof item === "string") : [],
        pingInterval: typeof record.pingInterval === "number" ? record.pingInterval : 25_000,
        pingTimeout: typeof record.pingTimeout === "number" ? record.pingTimeout : 20_000,
        maxPayload: typeof record.maxPayload === "number" ? record.maxPayload : 1_000_000,
      };
    }
    case "1":
      return { type: "close" };
    case "2":
      return { type: "ping" };
    case "3":
      return { type: "pong" };
    case "4":
      return { type: "message", payload: rest };
    default:
      // Observed MAIA packets may omit Engine.IO message type 4. Preserve
      // 40/42/... as raw legacy frames; the client can decode both forms.
      return { type: "unknown", raw: packet };
  }
}

/**
 * Split a raw payload stream into packets.
 *
 * Long-polling delivers one JSON array of packets per HTTP response
 * (`["0{…}", "42/chat,[…]"]`), while the WebSocket transport delivers them one
 * per frame. Both are handled: the array form is unwrapped first, then every
 * element is returned in order.
 */
export function splitEngineIoPackets(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  // Engine.IO v4 polling batches packets with U+001E. Some compatibility
  // layers instead return a JSON string array; accept both and bare packets.
  if (trimmed.includes("\x1e")) return trimmed.split("\x1e").filter(Boolean);
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new MaiaSocketError("packet array is not valid JSON");
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      throw new MaiaSocketError("packet array must contain only strings");
    }
    return parsed as string[];
  }
  return [trimmed];
}

/**
 * Decode the Socket.IO packet inside an Engine.IO MESSAGE payload. The payload
 * starts with the single-digit Socket.IO code (0/1/2/3/4), followed by the
 * optional namespace and data. For backward compatibility accept the captured
 * combined wire forms (40/41/42/43/44) too.
 */
export function parseSocketIoPacket(payload: string): SocketIoPacket {
  const separator = payload.indexOf(",");
  const head = separator === -1 ? payload : payload.slice(0, separator);
  const data = separator === -1 ? "" : payload.slice(separator + 1);
  let code: string;
  let namespace: string;
  if (/^4[0-4]/.test(head)) {
    code = head.slice(0, 2);
    namespace = head.slice(2) || "/";
  } else {
    code = head.slice(0, 1);
    namespace = head.slice(1) || "/";
  }
  switch (code) {
    case "0":
    case "40":
      return { type: "connect", namespace };
    case "1":
    case "41":
      return { type: "disconnect", namespace };
    case "2":
    case "42":
      return decodeEvent(namespace, data);
    case "3":
    case "43":
      return decodeAck(namespace, data);
    case "4":
    case "44":
      return { type: "connect_error", namespace, error: safeJson(data) };
    default:
      return { type: "unknown", namespace, raw: payload };
  }
}

function decodeEvent(namespace: string, data: string): SocketIoPacket {
  const parsed = safeJson(data);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new MaiaSocketError("event packet is not a non-empty array");
  }
  const [event, ...args] = parsed;
  if (typeof event !== "string" || !event) throw new MaiaSocketError("event packet has no event name");
  return { type: "event", namespace, event, args };
}

/**
 * Ack packets are `43<ns>,<id>[<args>]` — the id lives at the *start of the
 * data*, after the comma. Args, when present, follow the id directly as a JSON
 * array (`0[{"ok":true}]`), not after another comma.
 */
function decodeAck(namespace: string, data: string): SocketIoPacket {
  const match = /^(\d+)([\s\S]*)$/.exec(data);
  if (!match) throw new MaiaSocketError("ack packet has no id");
  const ackId = Number(match[1]);
  const rest = match[2] ?? "";
  const args = rest ? (safeJson(rest) as unknown[]) : [];
  return { type: "ack", namespace, ackId, args: Array.isArray(args) ? args : [args] };
}

function safeJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new MaiaSocketError("packet payload is not valid JSON");
  }
}

/** Encode an Engine.IO control packet. */
export function encodeEngineIoPacket(packet: EngineIoPacket): string {
  switch (packet.type) {
    case "open":
      // Only the fields the server sent, in the order it sent them; `type` is
      // a local tag, not part of the wire format.
      return `0${JSON.stringify({
        sid: packet.sid,
        upgrades: packet.upgrades,
        pingInterval: packet.pingInterval,
        pingTimeout: packet.pingTimeout,
        maxPayload: packet.maxPayload,
      })}`;
    case "close":
      return "1";
    case "ping":
      return "2";
    case "pong":
      return "3";
    case "message":
      return `4${packet.payload}`;
    default:
      throw new MaiaSocketError(`cannot encode ${(packet as { type: string }).type}`);
  }
}

/** Encode a Socket.IO event packet (`42<ns>,[event, ...args]`). */
export function encodeSocketIoEvent(namespace: string, event: string, args: unknown[]): string {
  const ns = namespace.startsWith("/") ? namespace : `/${namespace}`;
  return `42${ns},${JSON.stringify([event, ...args])}`;
}

/** Encode a Socket.IO namespace CONNECT packet (`40<ns>,`). */
export function encodeSocketIoConnect(namespace: string): string {
  const ns = namespace.startsWith("/") ? namespace : `/${namespace}`;
  return `40${ns},`;
}
