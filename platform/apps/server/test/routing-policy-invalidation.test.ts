import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type HTTPMethods } from "fastify";
import { registerControlRoutes, requireAdmin } from "../src/routes.js";
import { PlatformService } from "../src/service.js";

/** No engine, credentials or quota calls: only exercise the admin route wiring. */
function fixture(t: TestContext, mutationFails = false, tickFails = false) {
  const events: string[] = [];
  const mutate = async () => {
    events.push("mutate");
    if (mutationFails) throw new Error("fixture mutation failed");
    return { ok: true };
  };
  const service = {
    sessionSecret: "fixture-session-secret",
    store: {
      authenticate: (token: string) => token === "fixture-admin" ? { id: "admin", kind: "admin" } : null,
    },
    adapters: {
      agent2api: {
        createAccount: mutate,
        updateAccount: mutate,
        deleteAccount: mutate,
        checkin: mutate,
        refreshUsageDetailed: mutate,
        claimOnboarding: mutate,
        loomySmsVerify: mutate,
        growthTask: mutate,
        growthSchool: mutate,
        growthTravel: mutate,
        runTravelSchedule: mutate,
        runCheckinSchedule: mutate,
        runAutoCheckin: mutate,
        saveCheckinSchedule: mutate,
        deleteCheckinSchedule: mutate,
        configureAutoCheckin: mutate,
        configureTravelSchedule: mutate,
      },
    },
    routingPolicy: { invalidate: () => { events.push("invalidate"); } },
    mesh: { invalidate: () => { events.push("mesh"); } },
    aggregator: {
      tick: async () => {
        events.push("tick");
        if (tickFails) throw new Error("fixture aggregation failed");
      },
    },
  } as unknown as PlatformService;
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  app.addHook("preHandler", requireAdmin(service));
  registerControlRoutes(app, service);
  return { app, events };
}

const cases: Array<{ method: HTTPMethods; url: string; payload?: Record<string, unknown>; mesh?: boolean; tick?: false }> = [
  { method: "POST", url: "/api/agent2api/accounts", payload: { provider: "fixture-provider" } },
  { method: "PATCH", url: "/api/agent2api/accounts/fixture", payload: { enabled: false }, mesh: true },
  { method: "DELETE", url: "/api/agent2api/accounts/fixture", mesh: true },
  { method: "DELETE", url: "/api/onboard/accounts/fixture", mesh: true },
  { method: "POST", url: "/api/agent2api/accounts/fixture/checkin" },
  { method: "POST", url: "/api/agent2api/checkin", payload: { id: "fixture" } },
  { method: "POST", url: "/api/agent2api/accounts/fixture/refresh" },
  { method: "POST", url: "/api/agent2api/usage/refresh" },
  { method: "POST", url: "/api/agent2api/accounts/fixture/onboarding/claim" },
  { method: "POST", url: "/api/onboard/sms/verify", payload: { phone: "13800000000", code: "123456" } },
  { method: "POST", url: "/api/agent2api/accounts/fixture/growth/task", payload: { code: "fixture-task" }, tick: false },
  { method: "POST", url: "/api/agent2api/accounts/fixture/growth/school", payload: {}, tick: false },
  { method: "POST", url: "/api/agent2api/accounts/fixture/growth/travel", tick: false },
  { method: "POST", url: "/api/agent2api/travel-schedule/run", tick: false },
  { method: "POST", url: "/api/agent2api/checkin-schedules/fixture/run" },
  { method: "POST", url: "/api/agent2api/auto-checkin/run" },
];

for (const route of cases) {
  const expected = ["mutate", "invalidate", ...(route.mesh ? ["mesh"] : []), ...(route.tick === false ? [] : ["tick"])];
  test(`routing invalidation: ${route.method} ${route.url} drops old facts after mutation`, async (t) => {
    const { app, events } = fixture(t);
    const response = await app.inject({
      ...route,
      headers: { authorization: "Bearer fixture-admin" },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(events, expected);
  });

  test(`routing invalidation: rejected ${route.method} ${route.url} leaves old facts untouched`, async (t) => {
    const { app, events } = fixture(t, true);
    const response = await app.inject({ ...route, headers: { authorization: "Bearer fixture-admin" } });
    assert.equal(response.statusCode, 502, response.body);
    assert.deepEqual(events, ["mutate"]);
  });

  test(`routing invalidation: unauthorized ${route.method} ${route.url} never mutates`, async (t) => {
    const { app, events } = fixture(t);
    const response = await app.inject(route);
    assert.equal(response.statusCode, 401, response.body);
    assert.deepEqual(events, []);
  });

  if (route.tick !== false) {
    test(`routing invalidation: aggregation failure after ${route.method} ${route.url} still drops old facts`, async (t) => {
      const { app, events } = fixture(t, false, true);
      const response = await app.inject({ ...route, headers: { authorization: "Bearer fixture-admin" } });
      assert.equal(response.statusCode, 502, response.body);
      assert.deepEqual(events, expected);
    });
  }
}

for (const route of [
  { url: "/api/agent2api/checkin-schedules", payload: { label: "fixture", enabled: true, time: "09:00" } },
  { url: "/api/agent2api/checkin-schedules/fixture/delete", payload: {} },
  { url: "/api/agent2api/auto-checkin", payload: { enabled: true } },
  { url: "/api/agent2api/travel-schedule", payload: { enabled: true, times: ["09:00"] } },
]) {
  test(`routing invalidation: configuration-only ${route.url} does not drop quota facts`, async (t) => {
    const { app, events } = fixture(t);
    const response = await app.inject({ method: "POST", ...route, headers: { authorization: "Bearer fixture-admin" } });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(events, ["mutate"]);
  });
}

test("catalog refresh also invalidates routing facts without clearing profile signatures", () => {
  let invalidated = 0;
  const service = {
    catalogCache: { at: 1, entries: [] },
    routingPolicy: { invalidate: () => { invalidated += 1; } },
  };
  PlatformService.prototype.refreshEngineCatalog.call(service as unknown as PlatformService);
  assert.equal(service.catalogCache, null);
  assert.equal(invalidated, 1);
});
