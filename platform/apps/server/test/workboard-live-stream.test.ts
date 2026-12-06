import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import Fastify from "fastify";
import { registerWorkboardRoutes } from "../src/workboard.js";
import { beginLiveGatewayRequest, subscribeGatewayLive } from "../src/workboard-live.js";

test("stream emits request metadata and completion immediately, without payloads", async () => {
  const owner = {};
  const app = Fastify();
  registerWorkboardRoutes(app, owner as any);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  let response: Response | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    response = await fetch(`${origin}/api/workboard/live/stream`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const next = async (): Promise<string> => {
      for (let i = 0; i < 100; i += 1) {
        if (text.includes("event: finished")) return text;
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      assert.fail("completion event did not arrive");
      return text;
    };
    const pending = next();
    const reply = new EventEmitter() as EventEmitter & { statusCode: number };
    reply.statusCode = 200;
    const activity = beginLiveGatewayRequest(owner, reply, { model: "pool/example", stream: true });
    activity.update("agent2api", "example");
    reply.emit("finish");
    const payload = await pending;
    assert.match(payload, /event: started/);
    assert.match(payload, /event: updated/);
    assert.match(payload, /event: finished/);
    assert.match(payload, /"status":200/);
    assert.match(payload, /"state":"success"/);
    assert.equal(/"outputTokens":null/.test(payload), true);
  } finally {
    if (unsubscribe) unsubscribe();
    controller.abort();
    await app.close();
  }
});

test("history route rejects invalid ranges and unknown time grains", async () => {
  const app = Fastify();
  registerWorkboardRoutes(app, { config: { dataDir: "/tmp/workboard-history-route-test" } } as any);
  try {
    const grain = await app.inject({ url: "/api/workboard/history?grain=fortnight" });
    assert.equal(grain.statusCode, 400);
    const dates = await app.inject({ url: "/api/workboard/history?grain=hour&from=2025-03-11&to=2025-03-12" });
    assert.equal(dates.statusCode, 400);
  } finally { await app.close(); }
});

test("subscriber cleanup stops delivery and live completion carries gateway status", () => {
  const owner = {};
  const events: any[] = [];
  const unsubscribe = subscribeGatewayLive(owner, (event) => events.push(event));
  const reply = new EventEmitter() as EventEmitter & { statusCode: number };
  reply.statusCode = 503;
  beginLiveGatewayRequest(owner, reply, { model: "example", stream: false });
  reply.emit("close");
  assert.deepEqual(events.map((event) => event.kind), ["started", "finished"]);
  assert.equal(events[1].request.state, "error");
  assert.equal(events[1].request.status, 503);
  assert.equal(events[1].request.ms >= 0, true);
  unsubscribe();
  beginLiveGatewayRequest(owner, reply, { model: "another", stream: false });
  assert.equal(events.length, 2);
});
