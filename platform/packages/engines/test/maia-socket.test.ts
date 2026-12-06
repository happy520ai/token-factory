import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MaiaSocketError,
  encodeEngineIoPacket,
  encodeSocketIoConnect,
  encodeSocketIoEvent,
  parseEngineIoPacket,
  parseSocketIoPacket,
  splitEngineIoPackets,
} from "@coding-hub/engines";

test("maia-socket: parses the real Engine.IO handshake packet", () => {
  const packet = parseEngineIoPacket('0{"sid":"4YpGDITv-SBp6XfnABeT","upgrades":["websocket"],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  assert.equal(packet.type, "open");
  if (packet.type !== "open") return;
  assert.equal(packet.sid, "4YpGDITv-SBp6XfnABeT");
  assert.deepEqual(packet.upgrades, ["websocket"]);
  assert.equal(packet.pingInterval, 25_000);
  assert.equal(packet.maxPayload, 1_000_000);
});

test("maia-socket: parses Engine.IO controls and the 4 message envelope", () => {
  assert.deepEqual(parseEngineIoPacket("2"), { type: "ping" });
  assert.deepEqual(parseEngineIoPacket("3"), { type: "pong" });
  assert.deepEqual(parseEngineIoPacket("1"), { type: "close" });
  assert.deepEqual(parseEngineIoPacket('442/chat,["message",{"type":"CHAT_AUTHENTICATED"}]'), {
    type: "message",
    payload: '42/chat,["message",{"type":"CHAT_AUTHENTICATED"}]',
  });
});

test("maia-socket: long-polling delivers a bare open packet", () => {
  // Verified live: GET /socket.io/?EIO=4&transport=polling returns exactly this,
  // with no array wrapper.
  const raw = '0{"sid":"IBx0j5BpADDzsfxYABnU","upgrades":["websocket"],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}';
  assert.deepEqual(splitEngineIoPackets(raw), [raw]);
  const packet = parseEngineIoPacket(raw);
  assert.equal(packet.type, "open");
  if (packet.type !== "open") return;
  assert.equal(packet.sid, "IBx0j5BpADDzsfxYABnU");
  assert.deepEqual(packet.upgrades, ["websocket"]);
});

test("maia-socket: record-separator polling batches split into Engine.IO packets", () => {
  assert.deepEqual(splitEngineIoPackets('2\x1e442/chat,["message",{"type":"PING_TEST"}]'), [
    "2",
    '442/chat,["message",{"type":"PING_TEST"}]',
  ]);
});

test("maia-socket: an array of Engine.IO packets unwraps before Socket.IO parsing", () => {
  const raw = JSON.stringify([
    '0{"sid":"abc"}',
    '442/chat,["message",{"type":"CHAT_AUTHENTICATED"}]',
  ]);
  const packets = splitEngineIoPackets(raw);
  assert.equal(parseEngineIoPacket(packets[0]!).type, "open");
  const engineMessage = parseEngineIoPacket(packets[1]!);
  assert.equal(engineMessage.type, "message");
  if (engineMessage.type !== "message") return;
  const socketMessage = parseSocketIoPacket(engineMessage.payload);
  assert.equal(socketMessage.type, "event");
  if (socketMessage.type !== "event") return;
  assert.equal(socketMessage.namespace, "/chat");
  assert.deepEqual(socketMessage.args, [{ type: "CHAT_AUTHENTICATED" }]);
});

test("maia-socket: decodes standard Engine.IO message envelope before Socket.IO", () => {
  const standard = parseEngineIoPacket('442/chat,["message",{"type":"CHAT_AUTHENTICATED"}]');
  assert.equal(standard.type, "message");
  if (standard.type !== "message") return;
  assert.deepEqual(parseSocketIoPacket(standard.payload), {
    type: "event",
    namespace: "/chat",
    event: "message",
    args: [{ type: "CHAT_AUTHENTICATED" }],
  });
});

test("maia-socket: single packets are passed through unwrapped", () => {
  assert.deepEqual(splitEngineIoPackets('0{"sid":"x"}'), ['0{"sid":"x"}']);
  assert.deepEqual(splitEngineIoPackets("   "), []);
});

test("maia-socket: rejects malformed packets instead of guessing", () => {
  assert.throws(() => parseEngineIoPacket(""), MaiaSocketError);
  assert.throws(() => parseEngineIoPacket("0not-json"), MaiaSocketError);
  assert.throws(() => parseEngineIoPacket("0{}"), /sid/);
  assert.throws(() => splitEngineIoPackets("[1,2]"), MaiaSocketError);
});

test("maia-socket: decodes the /chat namespace CONNECT ack", () => {
  const packet = parseSocketIoPacket('40/chat,{"sid":"fRypycukn8XQd-tiABbx"}');
  assert.deepEqual(packet, { type: "connect", namespace: "/chat" });
});

test("maia-socket: decodes a /chat event and keeps every argument", () => {
  const packet = parseSocketIoPacket('42/chat,["message",{"type":"MAIA_STREAM","msg":"Hello"}]');
  assert.equal(packet.type, "event");
  if (packet.type !== "event") return;
  assert.equal(packet.namespace, "/chat");
  assert.equal(packet.event, "message");
  assert.deepEqual(packet.args, [{ type: "MAIA_STREAM", msg: "Hello" }]);
});

test("maia-socket: decodes acks and connect_error", () => {
  const ack = parseSocketIoPacket("43/chat,0[{\"ok\":true}]");
  assert.equal(ack.type, "ack");
  if (ack.type !== "ack") return;
  assert.equal(ack.ackId, 0);
  assert.deepEqual(ack.args, [{ ok: true }]);
  assert.deepEqual(parseSocketIoPacket('44/chat,{"message":"unauthorized"}'), {
    type: "connect_error",
    namespace: "/chat",
    error: { message: "unauthorized" },
  });
});

test("maia-socket: unknown packet codes survive as unknown", () => {
  assert.deepEqual(parseEngineIoPacket("6upgrade"), { type: "unknown", raw: "6upgrade" });
  const packet = parseSocketIoPacket("42/other,[\"noop\"]");
  assert.equal(packet.type, "event");
  if (packet.type !== "event") return;
  assert.equal(packet.namespace, "/other");
  assert.deepEqual(parseSocketIoPacket("9/chat,nonsense"), { type: "unknown", namespace: "/chat", raw: "9/chat,nonsense" });
});

test("maia-socket: event packets without an event name are rejected", () => {
  assert.throws(() => parseSocketIoPacket("42/chat,[]"), MaiaSocketError);
  assert.throws(() => parseSocketIoPacket("42/chat,not-json"), MaiaSocketError);
});

test("maia-socket: round-trips the packets the client sends", () => {
  assert.equal(encodeSocketIoConnect("/chat"), "40/chat,");
  assert.equal(encodeSocketIoConnect("chat"), "40/chat,");
  const event = encodeSocketIoEvent("/chat", "message", [{ type: "CHAT_AUTHENTICATE", userId: "u1" }]);
  assert.equal(event, '42/chat,["message",{"type":"CHAT_AUTHENTICATE","userId":"u1"}]');
  const decoded = parseSocketIoPacket(event);
  assert.equal(decoded.type, "event");
  assert.equal(encodeEngineIoPacket({ type: "ping" }), "2");
  assert.equal(encodeEngineIoPacket({ type: "pong" }), "3");
  assert.equal(encodeEngineIoPacket({ type: "close" }), "1");
  assert.equal(encodeEngineIoPacket({ type: "open", sid: "s", upgrades: [], pingInterval: 1, pingTimeout: 1, maxPayload: 1 }), '0{"sid":"s","upgrades":[],"pingInterval":1,"pingTimeout":1,"maxPayload":1}');
});
