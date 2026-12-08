import assert from "node:assert/strict";
import test from "node:test";
import { createMappings, MODELS, selectModels } from "./onboard-openminds.mjs";

test("selectModels only includes verified OpenMinds models present in the catalog", () => {
  assert.deepEqual(selectModels({ data: [
    { id: "gpt-6-astra" },
    { id: "other-model" },
    { id: "gpt-6.1-sol" },
  ] }), MODELS);
  assert.deepEqual(selectModels({ data: [{ id: "gpt-6.1-sol" }] }), ["gpt-6.1-sol"]);
  assert.deepEqual(selectModels({ data: "invalid" }), []);
});

test("createMappings isolates the upstream ids behind provider-owned aliases", () => {
  assert.deepEqual(createMappings(MODELS), [
    { alias: "openminds-gpt-6.1-sol", target: "gpt-6.1-sol", enabled: true },
    { alias: "openminds-gpt-6-astra", target: "gpt-6-astra", enabled: true },
  ]);
});
