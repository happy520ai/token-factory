import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HOOK_SOURCE = await readFile(new URL("../page-hook.js", import.meta.url), "utf8");
const ORIGIN = "https://arena.ai";
const EVALUATION_URL = "https://arena.ai/nextjs-api/stream/post-to-evaluation/11111111-2222-4333-8444-555555555555";
const JOB_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const MAX_FRAMES_BYTES = 512 * 1024;

function createHarness(fetchImpl) {
  const calls = [];
  const messages = [];
  const listeners = [];
  const window = {
    location: { origin: ORIGIN, href: `${ORIGIN}/code` },
    fetch(input, init) {
      calls.push({ input, init });
      try {
        return Promise.resolve(fetchImpl(input, init, calls.length));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
    postMessage(data, targetOrigin) {
      messages.push({ data, targetOrigin });
    },
  };
  const sandbox = {
    window,
    location: window.location,
    URL,
    Response,
    Request,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Promise,
    JSON,
    Error,
    Object,
    Array,
    Set,
    Number,
    String,
    Boolean,
    Math,
    Date,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(HOOK_SOURCE, sandbox, { filename: "page-hook.js" });

  function dispatch(data, overrides = {}) {
    for (const listener of listeners) {
      listener({ source: window, origin: ORIGIN, data, ...overrides });
    }
  }

  function arm(prompt = "hello world", jobId = JOB_ID) {
    dispatch({ type: "arena-browser-relay/arm", jobId, prompt });
  }

  function captures() {
    return messages.filter((entry) => entry.data.type === "arena-browser-relay/capture");
  }

  function errors() {
    return messages.filter((entry) => entry.data.type === "arena-browser-relay/error");
  }

  return { window, calls, messages, listeners, dispatch, arm, captures, errors };
}

function textResponse(body, status = 200, contentType = "text/plain; charset=utf-8") {
  return new Response(new TextEncoder().encode(body), {
    status,
    headers: contentType ? { "content-type": contentType } : {},
  });
}

function jsonBody(content) {
  return JSON.stringify({ userMessage: { content } });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeoutMs = 1500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await delay(5);
  }
}

test("passes through unchanged and does not capture while unarmed", async () => {
  const marker = textResponse("unarmed-response");
  const harness = createHarness(() => marker);

  const returned = await harness.window.fetch(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("hello world"),
  });
  assert.equal(harness.calls.length, 1, "original fetch must be called exactly once");
  assert.strictEqual(returned, marker, "the original response object is returned as-is");
  assert.equal(await returned.text(), "unarmed-response");
  await delay(25);
  assert.equal(harness.captures().length, 0, "unarmed requests are never captured");
  assert.equal(harness.messages.filter((entry) => entry.data.type === "arena-browser-relay/ready").length, 1);
});

test("requires exact prompt equality and emits only the safe capture fields", async () => {
  const harness = createHarness(() => textResponse("a0:ok\nd0:done"));
  harness.arm("hello world");

  const mismatch = await harness.window.fetch(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("hello world!"),
  });
  assert.equal(await mismatch.text(), "a0:ok\nd0:done");
  await delay(25);
  assert.equal(harness.captures().length, 0, "a near match must not capture");
  assert.equal(harness.calls.length, 1);

  const matched = await harness.window.fetch(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("hello world"),
  });
  assert.equal(await matched.text(), "a0:ok\nd0:done");
  await waitFor(() => harness.captures().length === 1, "capture");

  const capture = harness.captures()[0];
  assert.equal(capture.targetOrigin, ORIGIN);
  assert.deepEqual(
    Object.keys(capture.data).sort(),
    ["frames", "id", "jobId", "type"],
    "only jobId, id and frames are posted",
  );
  assert.equal(capture.data.type, "arena-browser-relay/capture");
  assert.equal(capture.data.jobId, JOB_ID);
  assert.equal(capture.data.id, "11111111-2222-4333-8444-555555555555");
  assert.equal(capture.data.frames, "a0:ok\nd0:done");
  assert.equal(JSON.stringify(capture.data).includes("hello world"), false, "prompt is not forwarded");
});

test("matches Request input without consuming its body", async () => {
  const harness = createHarness(() => textResponse("request-input"));
  harness.arm("request prompt");
  const request = new Request(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("request prompt"),
  });

  const response = await harness.window.fetch(request);
  assert.equal(harness.calls.length, 1);
  assert.strictEqual(harness.calls[0].input, request);
  assert.equal(request.bodyUsed, false, "the original Request body is not consumed");
  assert.equal(await response.text(), "request-input");
  await waitFor(() => harness.captures().length === 1, "capture");
  assert.equal(harness.captures()[0].data.frames, "request-input");
});

test("disarms after the first matched request and never captures twice", async () => {
  const harness = createHarness(() => textResponse("once"));
  harness.arm("once prompt");
  const init = { method: "POST", body: jsonBody("once prompt") };

  await harness.window.fetch(EVALUATION_URL, init);
  await waitFor(() => harness.captures().length === 1, "first capture");
  await harness.window.fetch(EVALUATION_URL, init);
  await delay(25);

  assert.equal(harness.calls.length, 2, "each page request passes through once");
  assert.equal(harness.captures().length, 1, "a matched job captures only once");
});

test("ignores wrong paths, methods, origins and spoofed arm messages", async () => {
  const harness = createHarness(() => textResponse("ignored"));
  harness.arm("secret prompt");

  await harness.window.fetch("https://arena.ai/nextjs-api/stream/other", {
    method: "POST",
    body: jsonBody("secret prompt"),
  });
  await harness.window.fetch(EVALUATION_URL, {
    method: "GET",
    body: jsonBody("secret prompt"),
  });
  await harness.window.fetch("https://example.invalid/nextjs-api/stream/post-to-evaluation/11111111-2222-4333-8444-555555555555", {
    method: "POST",
    body: jsonBody("secret prompt"),
  });
  harness.dispatch({ type: "arena-browser-relay/arm", jobId: JOB_ID, prompt: "other" }, {
    origin: "https://not-arena.ai",
  });
  await delay(25);

  assert.equal(harness.calls.length, 3);
  assert.equal(harness.captures().length, 0);
});

test("exotic throwing init getters never prevent the native fetch pass-through", async () => {
  const marker = textResponse("still-passed-through");
  const harness = createHarness(() => marker);
  harness.arm("getter prompt");
  const init = {
    method: "POST",
    get body() {
      throw new Error("hostile body getter");
    },
  };

  const returned = await harness.window.fetch(EVALUATION_URL, init);
  assert.strictEqual(returned, marker);
  assert.equal(harness.calls.length, 1, "native fetch is still called exactly once");
  assert.equal(await returned.text(), "still-passed-through");
  await delay(25);
  assert.equal(harness.messages.some((entry) => entry.data.type === "arena-browser-relay/error"), false);
  assert.equal(harness.captures().length, 0);
});

test("a 512 KiB body is captured and a larger body fails closed", async () => {
  const exact = "x".repeat(MAX_FRAMES_BYTES);
  const accepted = createHarness(() => textResponse(exact));
  accepted.arm("large");
  await accepted.window.fetch(EVALUATION_URL, { method: "POST", body: jsonBody("large") });
  await waitFor(() => accepted.captures().length === 1, "boundary capture");
  assert.equal(accepted.captures()[0].data.frames.length, MAX_FRAMES_BYTES);

  const oversized = "y".repeat(MAX_FRAMES_BYTES + 1);
  const rejected = createHarness(() => textResponse(oversized));
  rejected.arm("large");
  const response = await rejected.window.fetch(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("large"),
  });
  await waitFor(() => rejected.errors().length === 1, "oversize error");
  assert.deepEqual({ ...rejected.errors()[0].data }, {
    type: "arena-browser-relay/error",
    jobId: JOB_ID,
    code: "invalid_stream",
  });
  assert.equal(rejected.captures().length, 0);
  assert.equal((await response.text()).length, MAX_FRAMES_BYTES + 1, "the original response is untouched");
});

test("bounded cancellation touches only the clone", async () => {
  let cloneCancelled = false;
  const original = { marker: "original-response" };
  const response = {
    ok: true,
    status: 200,
    headers: { get: () => "text/plain" },
    body: { untouched: true },
    clone() {
      return {
        body: {
          getReader() {
            let sent = false;
            return {
              async read() {
                if (sent) return { done: true, value: undefined };
                sent = true;
                return { done: false, value: new Uint8Array(MAX_FRAMES_BYTES + 1) };
              },
              async cancel() {
                cloneCancelled = true;
              },
              releaseLock() {},
            };
          },
        },
      };
    },
  };
  const harness = createHarness(() => response);
  harness.arm("cancel test");
  const returned = await harness.window.fetch(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("cancel test"),
  });
  await waitFor(() => harness.errors().length === 1, "cancel error");

  assert.strictEqual(returned, response);
  assert.equal(original.marker, "original-response");
  assert.deepEqual(response.body, { untouched: true }, "only the clone is cancelled");
  assert.equal(cloneCancelled, true);
  assert.equal(harness.errors()[0].data.code, "invalid_stream");
});

test("response.clone failure maps to invalid_stream without touching the original", async () => {
  const original = { marker: "clone-original" };
  const response = {
    ok: true,
    status: 200,
    headers: { get: () => "text/plain" },
    body: { marker: "original-body" },
    clone() {
      throw new Error("clone unavailable");
    },
  };
  const harness = createHarness(() => response);
  harness.arm("clone failure");
  const returned = await harness.window.fetch(EVALUATION_URL, {
    method: "POST",
    body: jsonBody("clone failure"),
  });
  await waitFor(() => harness.errors().length === 1, "clone failure error");
  assert.strictEqual(returned, response);
  assert.deepEqual({ ...harness.errors()[0].data }, {
    type: "arena-browser-relay/error",
    jobId: JOB_ID,
    code: "invalid_stream",
  });
  assert.deepEqual(original, { marker: "clone-original" });
  assert.deepEqual(response.body, { marker: "original-body" });
  assert.equal(harness.captures().length, 0);
});

test("maps status and MIME failures to safe enum codes without bodies", async () => {
  const cases = [
    { status: 403, contentType: "text/plain", code: "verification_required", secret: "cookie-secret" },
    { status: 401, contentType: "text/plain", code: "verification_required", secret: "other-secret" },
    { status: 429, contentType: "text/plain", code: "upstream_error", secret: "rate-secret" },
    { status: 500, contentType: "text/plain", code: "upstream_error", secret: "error-secret" },
    { status: 200, contentType: "application/json", code: "invalid_stream", secret: "mime-secret" },
    { status: 200, contentType: "", code: "invalid_stream", secret: "missing-mime-secret" },
  ];

  for (const item of cases) {
    const harness = createHarness(() => textResponse(item.secret, item.status, item.contentType));
    harness.arm("status prompt");
    const response = await harness.window.fetch(EVALUATION_URL, {
      method: "POST",
      body: jsonBody("status prompt"),
    });
    await waitFor(() => harness.errors().length === 1, `error ${item.status} ${item.contentType}`);
    const posted = JSON.stringify(harness.errors()[0].data);
    assert.deepEqual({ ...harness.errors()[0].data }, {
      type: "arena-browser-relay/error",
      jobId: JOB_ID,
      code: item.code,
    });
    assert.equal(posted.includes(item.secret), false, "upstream error bodies are never forwarded");
    assert.equal(harness.captures().length, 0);
    assert.equal(await response.text(), item.secret, "the original response remains readable");
  }
});

test("transport rejection maps to upstream_error and remains the caller's rejection", async () => {
  const harness = createHarness(() => Promise.reject(new Error("network down")));
  harness.arm("transport prompt");
  await assert.rejects(
    harness.window.fetch(EVALUATION_URL, { method: "POST", body: jsonBody("transport prompt") }),
    /network down/,
  );
  await waitFor(() => harness.errors().length === 1, "transport error");
  assert.deepEqual({ ...harness.errors()[0].data }, {
    type: "arena-browser-relay/error",
    jobId: JOB_ID,
    code: "upstream_error",
  });
});
