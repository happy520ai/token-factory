import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { balanceGatewayCandidates, beginGatewayLoad, gatewayCandidateLoad, gatewayEngineLoad } from "../src/gateway-load.js";
import type { EngineCandidate } from "../src/engine-catalog.js";

const candidates: EngineCandidate[] = [{ engine: "magpie", model: "m1" }, { engine: "agent2api", model: "m1" }];

test("精确负载：切换引擎、重复更新和 finish/close 都只结算一次", () => {
  const owner = {};
  const response = new EventEmitter();
  const lease = beginGatewayLoad(owner, response);
  lease.update("magpie");
  lease.update("magpie");
  assert.equal(gatewayEngineLoad(owner, "magpie"), 1);
  lease.update("agent2api");
  assert.equal(gatewayEngineLoad(owner, "magpie"), 0);
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 1);
  response.emit("finish");
  response.emit("close");
  lease.release();
  lease.update("magpie");
  assert.equal(gatewayEngineLoad(owner, "magpie"), 0);
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 0);
  assert.equal(response.listenerCount("finish"), 0);
  assert.equal(response.listenerCount("close"), 0);
});

test("精确负载：同一引擎按模型独立计数，切换与释放不泄漏", () => {
  const owner = {};
  const first = beginGatewayLoad(owner, new EventEmitter());
  const second = beginGatewayLoad(owner, new EventEmitter());
  first.update("agent2api", "claude-fable-5.2");
  second.update("agent2api", "qwen3.8-27b");
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 2);
  assert.equal(gatewayCandidateLoad(owner, { engine: "agent2api", model: "claude-fable-5.2" }), 1);
  assert.equal(gatewayCandidateLoad(owner, { engine: "agent2api", model: "qwen3.8-27b" }), 1);
  first.update("agent2api", "qwen3.8-27b");
  assert.equal(gatewayCandidateLoad(owner, { engine: "agent2api", model: "claude-fable-5.2" }), 0);
  assert.equal(gatewayCandidateLoad(owner, { engine: "agent2api", model: "qwen3.8-27b" }), 2);
  first.release();
  second.release();
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 0);
  assert.equal(gatewayCandidateLoad(owner, { engine: "agent2api", model: "qwen3.8-27b" }), 0);
});

test("精确负载：超过看板容量仍完整计数，服务实例互不干扰", () => {
  const owner = {};
  const other = {};
  const leases = Array.from({ length: 1200 }, () => beginGatewayLoad(owner, new EventEmitter()));
  const isolated = beginGatewayLoad(other, new EventEmitter());
  for (const lease of leases) lease.update("magpie");
  isolated.update("agent2api");
  assert.equal(gatewayEngineLoad(owner, "magpie"), 1200);
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 0);
  assert.equal(gatewayEngineLoad(other, "magpie"), 0);
  assert.equal(gatewayEngineLoad(other, "agent2api"), 1);
  for (const lease of leases) lease.release();
  isolated.release();
  assert.equal(gatewayEngineLoad(owner, "magpie"), 0);
  assert.equal(gatewayEngineLoad(other, "agent2api"), 0);
});

test("精确负载：已断开的响应不登记，等待重试时可解除并重新登记", () => {
  const owner = {};
  const response = Object.assign(new EventEmitter(), { destroyed: false });
  const lease = beginGatewayLoad(owner, response);
  lease.update("magpie");
  lease.update(null);
  assert.equal(gatewayEngineLoad(owner, "magpie"), 0);
  lease.update("agent2api");
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 1);
  response.destroyed = true;
  lease.update("magpie");
  assert.equal(gatewayEngineLoad(owner, "agent2api"), 0);
  assert.equal(gatewayEngineLoad(owner, "magpie"), 0);
  const closed = beginGatewayLoad(owner, response);
  closed.update("magpie");
  assert.equal(gatewayEngineLoad(owner, "magpie"), 0);
  assert.equal(response.listenerCount("close"), 0);
});

test("择闲：同负载沿用轮询，非同档候选不进入选择，关闭时严格回退轮询", () => {
  const owner = {};
  const lease = beginGatewayLoad(owner, new EventEmitter());
  assert.deepEqual(balanceGatewayCandidates(owner, candidates, 0, true), candidates);
  assert.deepEqual(balanceGatewayCandidates(owner, candidates, 1, true), [candidates[1], candidates[0]]);
  lease.update("magpie");
  assert.equal(balanceGatewayCandidates(owner, candidates, 0, true)[0]?.engine, "agent2api");
  assert.equal(balanceGatewayCandidates(owner, candidates, 0, false)[0]?.engine, "magpie");
  assert.equal(balanceGatewayCandidates(owner, [candidates[0]!], 0, true)[0]?.engine, "magpie");
  assert.deepEqual(balanceGatewayCandidates(owner, [], 0, true), []);
  assert.deepEqual(candidates.map((candidate) => candidate.engine), ["magpie", "agent2api"]);
  lease.release();
});
