import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { handleGatewayModels } from "../src/gateway.js";
import { PlatformService } from "../src/service.js";
import { SMART_ROUTE_ALIASES } from "../src/smart-route.js";

function serviceFixture() {
  return {
    adapters: {
      magpie: { models: async () => [{ id: "fixture/model" }] },
      agent2api: { models: async () => [{ id: "smart-route-auto" }, { id: "glm-5.3" }] },
    },
    store: { authenticate: (token: string) => token === "fixture-token" ? { id: "test", kind: "client" } : null },
    sessionSecret: "fixture-secret",
    vibeClient: null,
    hordeImages: { models: () => [] },
    hexideImages: { models: () => [] },
    voiceModels: () => [],
    mergedModels: PlatformService.prototype.mergedModels,
  } as unknown as PlatformService;
}

test("Smart-route discovery: built-in aliases have bare IDs and conservative capabilities", async () => {
  const models = await serviceFixture().mergedModels();
  for (const id of Object.keys(SMART_ROUTE_ALIASES)) {
    const aliases = models.filter((model) => model.id === id);
    assert.equal(aliases.length, 1, id);
    const alias = aliases[0]!;
    assert.equal(alias.ownedBy, "coding-hub");
    assert.equal(alias.kind, "chat");
    assert.deepEqual(alias.inputModalities, ["text"]);
    assert.deepEqual(alias.outputModalities, ["text"]);
    assert.equal(alias.supportsReasoning, undefined);
    assert.equal(alias.reasoningLevels, undefined);
  }
  // An upstream with the same name remains explicitly namespaced.
  assert.ok(models.some((model) => model.id === "pool/smart-route-auto"));
  assert.ok(models.some((model) => model.id === "pool/glm-5.3"));
  assert.ok(models.some((model) => model.id === "magpie/fixture/model"));
});

test("Smart-route discovery: aliases remain discoverable with both engines offline", async () => {
  const service = serviceFixture();
  service.adapters.magpie.models = async () => { throw new Error("fixture offline"); };
  service.adapters.agent2api.models = async () => { throw new Error("fixture offline"); };
  const models = await service.mergedModels();
  assert.deepEqual(models.filter((model) => model.ownedBy === "coding-hub").map((model) => model.id), Object.keys(SMART_ROUTE_ALIASES));
});

test("Smart-route discovery: authenticated gateway listing exposes aliases; invalid credentials do not", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const service = serviceFixture();
  app.get("/gw/v1/models", async (request, reply) => handleGatewayModels(request, reply, service));
  const invalid = await app.inject({ method: "GET", url: "/gw/v1/models", headers: { authorization: "Bearer invalid" } });
  assert.equal(invalid.statusCode, 401);
  const response = await app.inject({ method: "GET", url: "/gw/v1/models", headers: { authorization: "Bearer fixture-token" } });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.object, "list");
  const ids = body.data.map((model: { id: string }) => model.id);
  assert.ok(Object.keys(SMART_ROUTE_ALIASES).every((id) => ids.includes(id)));
});
