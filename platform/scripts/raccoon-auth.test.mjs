import assert from "node:assert/strict";
import test from "node:test";
import { checkRaccoonToken } from "./raccoon-auth.mjs";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("validates account with a read-only balance request and never sends a model request", async () => {
  let request;
  const result = await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return jsonResponse({ code: 0, data: { owner_id: 12345, available_points: 900 } });
    },
  });

  assert.deepEqual(result, { ok: true, ownerId: "12345", availablePoints: 900 });
  assert.equal(request.url, "https://xiaohuanxiong.com/api/web/points/v1/balance");
  assert.equal(request.options.method, "GET");
  assert.equal(request.options.headers.Authorization, "Bearer secret-token");
  assert.equal(request.options.headers["New-Api-User"], "12345");
});

test("does not report an upstream credential rejection as a network failure", async () => {
  const result = await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async () => jsonResponse({ code: 401, message: "token expired" }),
  });

  assert.deepEqual(result, { ok: false, reason: "upstream_rejected", code: 401 });
});

test("rejects a balance belonging to another account identity", async () => {
  const result = await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async () => jsonResponse({ code: 0, data: { owner_id: 54321, available_points: 900 } }),
  });

  assert.deepEqual(result, { ok: false, reason: "identity_mismatch" });
});

test("distinguishes non-JSON and HTTP failures", async () => {
  assert.deepEqual(await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async () => new Response("not-json", { status: 200 }),
  }), { ok: false, reason: "invalid_json" });

  assert.deepEqual(await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async () => new Response("denied", { status: 403 }),
  }), { ok: false, reason: "http_403" });
});

test("rejects missing success codes and null balances", async () => {
  assert.equal((await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async () => jsonResponse({ code: null, data: { owner_id: 12345, available_points: 0 } }),
  })).ok, false);
  assert.equal((await checkRaccoonToken("secret-token", 12345, {
    fetchImpl: async () => jsonResponse({ code: 0, data: { owner_id: 12345, available_points: null } }),
  })).ok, false);
});

test("validates credentials and user identity before issuing a request", async () => {
  let called = false;
  const fetchImpl = async () => { called = true; return jsonResponse({}); };

  assert.deepEqual(await checkRaccoonToken("", 12345, { fetchImpl }), { ok: false, reason: "missing_token" });
  assert.deepEqual(await checkRaccoonToken("secret-token", "", { fetchImpl }), { ok: false, reason: "invalid_user_id" });
  assert.equal(called, false);
});
