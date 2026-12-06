import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Minimal real-upstream E2E checks. No account, routing or server changes.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const base = "http://127.0.0.1:8480";
const token = readFileSync(join(root, "data/admin-token.txt"), "utf8").trim();
const db = new DatabaseSync(join(root, "data/platform.db"), { readOnly: true });
const runId = randomUUID();
const report = { runId, startedAt: new Date().toISOString(), base, results: [] };
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const expectedText = `OK ${runId}`;
const content = `Reply with exactly: ${expectedText}`;
const smartRouteOnly = process.argv.includes("--smart-route-only");
const routeBefore = await (await fetch(`${base}/api/routes`, { headers, signal: AbortSignal.timeout(15_000) })).json();
const smartRoute = routeBefore.routes?.find((route) => route.pattern === "smart-route" && route.enabled);
report.smartRoute = smartRoute;
const maxId = () => db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM gateway_requests").get().id;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function check(name, path, { body, expected, authorized = true, raw = false, verify, audited = false } = {}) {
  const started = Date.now();
  const before = maxId();
  const result = { name, path, requestedModel: body?.model, stream: body?.stream === true, startedAt: new Date(started).toISOString() };
  try {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers, ...(!authorized ? { authorization: "Bearer e2e-invalid-credential" } : {}), "x-session-id": `e2e-${runId}-${report.results.length}` },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    });
    result.status = response.status;
    result.contentType = response.headers.get("content-type");
    result.fallback = Object.fromEntries([...response.headers].filter(([key]) => key.startsWith("x-platform-")));
    const text = await response.text();
    result.ms = Date.now() - started;
    let json;
    try { json = JSON.parse(text); } catch {}
    if (body?.stream) {
      const frames = text.split(/\r?\n\r?\n/).map((frame) => frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n")).filter(Boolean);
      const payloads = frames.flatMap((frame) => {
        try { return [JSON.parse(frame)]; } catch { return []; }
      });
      result.done = frames.some((frame) => frame.trim() === "[DONE]") || payloads.some((payload) => payload.type === "response.completed");
      result.content = payloads.map((payload) => payload.type === "response.output_text.delta" ? payload.delta ?? "" : payload.choices?.[0]?.delta?.content ?? "").join("");
      result.responseModel = payloads.map((payload) => payload.model ?? payload.response?.model).find(Boolean);
      result.sseErrors = payloads.filter((payload) => payload.error || ["error", "response.failed", "response.incomplete"].includes(payload.type) || payload.response?.error).map((payload) => JSON.stringify(payload).slice(0, 400));
    } else if (Array.isArray(json?.output)) {
      result.content = json.output.flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text ?? "").join("");
      result.responseModel = json.model;
      result.responseStatus = json.status;
      result.error = json.error ?? undefined;
      result.usage = json.usage;
    } else if (json?.choices) {
      result.content = json.choices[0]?.message?.content;
      result.responseModel = json.model;
      result.usage = json.usage;
    } else {
      result.error = json?.error ?? text.slice(0, 500);
    }
    if (audited) {
      for (let retry = 0; retry < 40; retry++) {
        result.audit = db.prepare("SELECT id,ts,token_id,engine,model,status,ms,stream FROM gateway_requests WHERE id > ? AND token_id = ? ORDER BY id").all(before, "admin");
        if (result.audit.length) break;
        await pause(50);
      }
    }
    if (expected !== undefined) assert.equal(response.status, expected);
    if (verify) await verify(result, json);
    result.ok = true;
  } catch (error) {
    result.ok = false;
    result.failure = String(error.message ?? error).slice(0, 1000);
    result.ms ??= Date.now() - started;
  }
  report.results.push(result);
  console.log(JSON.stringify(result));
}

const verifyChat = (result, expectedAuditCount = 1) => {
  assert.ok(typeof result.content === "string" && result.content.includes(expectedText), "Expected a nonempty answer containing this run's marker, not just HTTP 200");
  const successful = result.audit?.filter((record) => record.status === 200) ?? [];
  assert.equal(successful.length, expectedAuditCount, "Expected a final successful gateway audit");
};

const verifySmartRoute = (result, { stream, responses = false } = {}) => {
  assert.ok(smartRoute, "Expected the existing enabled smart-route mapping");
  verifyChat(result, 1);
  result.modelFallbackObserved = result.fallback["x-platform-model-fallback"] === "true";
  if (result.modelFallbackObserved) {
    const resolved = decodeURIComponent(result.fallback["x-platform-resolved-model"] ?? "");
    assert.equal(result.fallback["x-platform-requested-model"], "smart-route");
    assert.match(resolved, /^(?:agent2api|magpie)\//);
    assert.notEqual(resolved.split("/").slice(1).join("/"), smartRoute.targetModel, "The failed alias target must not be retried as its own fallback");
    assert.ok(result.audit.some((record) => record.status === 200 && `${record.engine}/${record.model}` === resolved), "Fallback header and successful audit disagree");
    if (responses) assert.equal(result.responseModel, resolved.split("/").slice(1).join("/"));
  } else {
    assert.equal(result.fallback["x-platform-model-fallback"], undefined);
    assert.ok(result.audit.some((record) => record.status === 200 && record.engine === smartRoute.engine && record.model === smartRoute.targetModel), "Healthy alias must stay on its configured target");
  }
  if (stream) {
    assert.ok(result.done, "SSE missing a successful terminal frame");
    assert.equal(result.sseErrors.length, 0, "SSE contains an error frame");
  }
  if (responses && !stream) assert.equal(result.responseStatus, "completed", "Responses did not complete");
};

try {
  if (!smartRoute) throw new Error("No enabled smart-route is configured");
  if (smartRouteOnly) {
    await check("explicit-smart-route-chat", "/gw/v1/chat/completions", {
      body: { model: "smart-route", messages: [{ role: "user", content }], max_tokens: 192, stream: false },
      expected: 200, audited: true, verify: (result) => verifySmartRoute(result),
    });
    await check("explicit-smart-route-chat-sse", "/gw/v1/chat/completions", {
      body: { model: "smart-route", messages: [{ role: "user", content }], max_tokens: 192, stream: true },
      expected: 200, audited: true, verify: (result) => verifySmartRoute(result, { stream: true }),
    });
    await check("explicit-smart-route-responses", "/gw/v1/responses", {
      body: {
        model: "smart-route", instructions: content,
        input: [{ role: "user", content }], max_output_tokens: 384, stream: false,
      },
      expected: 200, audited: true, verify: (result) => verifySmartRoute(result, { responses: true }),
    });
    await check("explicit-smart-route-responses-sse", "/gw/v1/responses", {
      body: {
        model: "smart-route", instructions: content,
        input: [{ role: "user", content }], max_output_tokens: 384, stream: true,
      },
      expected: 200, audited: true,
      verify: (result) => verifySmartRoute(result, { stream: true, responses: true }),
    });
  } else {
    await check("health", "/api/healthz", { expected: 200 });
    await check("invalid-credential", "/gw/v1/models", { expected: 401, authorized: false });
    await check("invalid-json", "/gw/v1/chat/completions", { body: "{", raw: true, expected: 400 });
    await check("bare-model-chat", "/gw/v1/chat/completions", {
      body: { model: "glm-5.3-max", messages: [{ role: "user", content }], max_tokens: 192, stream: false },
      expected: 200, audited: true, verify: (result) => verifyChat(result),
    });
    await check("bare-model-sse", "/gw/v1/chat/completions", {
      body: { model: "glm-5.3-max", messages: [{ role: "user", content }], max_tokens: 192, stream: true },
      expected: 200, audited: true,
      verify: (result) => { verifyChat(result); assert.ok(result.done, "SSE missing [DONE]"); assert.equal(result.sseErrors.length, 0); },
    });
    await check("explicit-smart-route", "/gw/v1/chat/completions", {
      body: { model: "smart-route", messages: [{ role: "user", content }], max_tokens: 192, stream: false },
      expected: 200, audited: true, verify: (result) => verifySmartRoute(result),
    });
  }
  const routeAfter = await (await fetch(`${base}/api/routes`, { headers, signal: AbortSignal.timeout(15_000) })).json();
  assert.deepEqual(routeAfter, routeBefore, "Routing configuration changed during E2E");
  report.routesUnchanged = true;
} catch (error) {
  report.error = String(error.message ?? error).slice(0, 1000);
} finally {
  db.close();
  report.finishedAt = new Date().toISOString();
  report.fallbackObserved = report.results.filter((result) => result.modelFallbackObserved).map((result) => result.name);
  report.ok = !report.error && report.results.every((result) => result.ok);
  const output = join(root, "data/logs", `e2e-model-fallback-live-${runId}.json`);
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({ report: output, ok: report.ok, passed: report.results.filter((result) => result.ok).length, total: report.results.length }));
  if (!report.ok) process.exitCode = 1;
}
