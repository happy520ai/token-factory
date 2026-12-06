import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkBoardRequest, WorkBoardSnapshot } from "../src/api.js";
import { mergeLiveGatewayUpdate, type LiveGatewayUpdate } from "../src/workboard-live-stream.js";

const request = (overrides: Partial<WorkBoardRequest> = {}): WorkBoardRequest => ({
  id: "live:1", source: "live", ts: 100, engine: "agent2api", provider: null, accountId: null,
  accountName: null, model: "model-a", upstreamModel: null, status: null, state: "active", ms: 10,
  ttftMs: null, inputTokens: null, cacheReadTokens: null, outputTokens: null, totalTokens: null, tokensPerSecond: null,
  attempts: null, error: null, stream: true, ...overrides,
});
const board = (): WorkBoardSnapshot => ({
  generatedAt: 100, since: 0, until: 100, accounts: [], supplies: [],
  summary: { accounts: 2, models: 1, trafficAccounts: 1, requests: 100, errors: 5, successRate: .95, avgMs: 200, avgTtftMs: 20, tokensPerSecond: 20, active: 2 },
  requests: { items: [request()], total: 100, limit: 20, offset: 0 }, notes: [],
});
const filters = { engine: "all" as const, model: "", accountId: "", status: "all" as const };
const event = (kind: "started" | "updated" | "finished", value = request()): LiveGatewayUpdate => ({ sequence: 1, kind, at: 120, request: value });

test("live stream only updates local metadata and never manufactures token measurements", () => {
  const before = board();
  const after = mergeLiveGatewayUpdate(before, event("updated", request({ upstreamModel: "actual-model" })), filters)!;
  assert.equal(after.summary.active, 2);
  assert.equal(after.summary.requests, 100);
  assert.equal(after.requests.items[0].upstreamModel, "actual-model");
  assert.equal(after.requests.items[0].outputTokens, null);
  assert.equal(after.requests.items[0].tokensPerSecond, null);
  assert.notEqual(after, before);
  assert.equal(before.requests.items[0].upstreamModel, null);
});

test("finished event decreases active once and keeps actual HTTP status and measured duration", () => {
  const finished = request({ state: "success", status: 200, ms: 2300 });
  const after = mergeLiveGatewayUpdate(board(), event("finished", finished), filters)!;
  assert.equal(after.summary.active, 1);
  assert.equal(after.requests.items[0].state, "success");
  assert.equal(after.requests.items[0].ms, 2300);
  assert.equal(after.requests.items[0].tokensPerSecond, null);
  const again = mergeLiveGatewayUpdate(after, event("finished", finished), filters)!;
  assert.equal(again.summary.active, 1);
});

test("new started request is inserted and obeys exact model filter", () => {
  const incoming = request({ id: "live:2", model: "model-b" });
  const allowed = mergeLiveGatewayUpdate(board(), event("started", incoming), filters)!;
  assert.equal(allowed.summary.active, 3);
  assert.equal(allowed.requests.items[0].id, "live:2");
  const filtered = mergeLiveGatewayUpdate(board(), event("started", incoming), { ...filters, model: "model-a" })!;
  assert.equal(filtered.summary.active, 2);
  assert.equal(filtered.requests.items.length, 1);
});

test("client disconnect keeps unknown outcome instead of reporting false success", () => {
  const after = mergeLiveGatewayUpdate(board(), event("finished", request({ state: "unknown", ms: 900 })), filters)!;
  assert.equal(after.requests.items[0].state, "unknown");
  assert.equal(after.summary.active, 1);
});

test("active-only filter removes completed row and decreases its active count", () => {
  const after = mergeLiveGatewayUpdate(board(), event("finished", request({ state: "success" })), { ...filters, status: "active" })!;
  assert.equal(after.summary.active, 1);
  assert.equal(after.requests.items.length, 0);
});

test("completed response updates request totals once and usage totals only from measured values", () => {
  const original = request();
  const finished = request({ state: "success", status: 200, totalTokens: 120, inputTokens: 100, cacheReadTokens: 25, outputTokens: 20 });
  const after = mergeLiveGatewayUpdate(board(), event("finished", finished), filters, original)!;
  assert.equal(after.summary.requests, 100);
  assert.equal(after.summary.errors, 5);
  assert.equal(after.summary.totalTokens, 120);
  assert.equal(after.summary.cacheReadTokens, 25);
  assert.equal(after.requests.items[0].status, 200);
  const again = mergeLiveGatewayUpdate(after, event("finished", finished), filters, finished)!;
  assert.equal(again.summary.requests, 100);
  assert.equal(again.summary.totalTokens, 120);
});
