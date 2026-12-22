import assert from "node:assert/strict";
import { parseProviderSuggestedModel, providerSuggestedFallback } from "../apps/server/dist/model-fallback.js";

const message = "上游返回 400: gpt-6.3-astra 暂停供应，恢复时间另行通知，请先切换到 gpt-6-astra 继续使用（Codex 输入 /model）。 gpt-6.3-astra is paused until further notice; please switch to gpt-6-astra.";
assert.equal(parseProviderSuggestedModel(message, "apifuli-gpt-6.3-astra"), "gpt-6-astra");
assert.equal(parseProviderSuggestedModel("invalid request parameter", "apifuli-gpt-6.3-astra"), null);
assert.equal(parseProviderSuggestedModel("gpt-6.2-sol is paused; switch to gpt-6-astra", "apifuli-gpt-6.3-astra"), null);

const original = { engine: "agent2api", model: "apifuli-gpt-6.3-astra" };
const replacement = { engine: "agent2api", model: "apifuli-gpt-6-astra" };
const catalog = [original, replacement, { engine: "agent2api", model: "openminds-gpt-6-astra" }];
assert.deepEqual(providerSuggestedFallback(original, "gpt-6-astra", catalog), {
  ...replacement,
  reason: "provider-suggested",
});
assert.equal(providerSuggestedFallback(original, "gpt-6-astra", [original, catalog[2]]), null);
assert.equal(providerSuggestedFallback(original, "gpt-6-astra", catalog, (candidate) => candidate.model === replacement.model), null);

console.log("apifuli paused-model fallback gate: 6 assertions passed");
