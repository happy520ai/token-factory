import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createHmac } from "node:crypto";
import { createBrowserToolSession } from "./browser-tool-session.mjs";

const ID = "11111111-1111-4111-8111-111111111111";
const EVALUATION = "22222222-2222-4222-8222-222222222222";
const TOKEN = "fixture-node-only-platform-secret";
const NONCE = "n".repeat(32);
const CONTROL = createHmac("sha256", TOKEN)
  .update(`arena-browser-tool-control-v1\nhttp://127.0.0.1:54321\n${NONCE}`).digest("base64url");

function fixture({ noJob = false, reject = null, response = null } = {}) {
  const job = { id: ID, prompt: "FIXTURE_REQUEST_ONLY", deadline: Date.now() + 180000 };
  const calls = [];
  const evaluations = [];
  let capture = null;
  let state = { phase: "idle", jobId: null, hookReady: true, deadline: null, consentedAt: null, error: null };
  const api = {
    status: () => ({ ...state }),
    begin(value) { state = { ...state, phase: "awaiting_consent", jobId: value.id, deadline: value.deadline }; return this.status(); },
    arm(id) { assert.equal(id, ID); state.phase = "armed"; return this.status(); },
    take(id) { assert.equal(id, ID); return capture; },
    finish(id) { assert.equal(id, ID); state.phase = "finished"; state.jobId = null; capture = null; return this.status(); },
  };
  const context = vm.createContext({
    window: {
      location: { origin: "https://arena.ai", href: "https://arena.ai/code" },
      fetch() { throw new Error("No Arena request is permitted in this test"); },
      addEventListener() {}, postMessage() {}, __arenaBrowserToolRelay: api,
    },
  });
  const tab = { playwright: { async evaluate(fn, arg) {
    evaluations.push({ source: fn.toString(), arg });
    context.__arg = arg;
    return vm.runInContext(`(${fn.toString()})(__arg)`, context);
  } } };
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, "http://127.0.0.1:54321");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer " + CONTROL);
    assert.equal(options.method, "POST");
    const path = url.pathname;
    calls.push({ path, body: JSON.parse(options.body) });
    if (reject === path) return new Response("do not echo this secret error", { status: 409 });
    if (response !== null) return new Response(response);
    return Response.json(path === "/claim" ? { job: noJob ? null : job } : { ok: true });
  };
  const options = { tab, companionUrl: "http://127.0.0.1:54321", controlNonce: NONCE, platformToken: TOKEN, fetchImpl };
  const session = createBrowserToolSession(options);
  return {
    session, job, calls, evaluations, options,
    consent() { state = { ...state, jobId: ID, phase: "consented", deadline: job.deadline, consentedAt: Date.now() }; },
    capture(value = { jobId: ID, id: EVALUATION, frames: "fixture stream" }) { capture = value; state.phase = "captured"; },
    setState(value) { state = { ...state, ...value }; },
  };
}

test("rejects non-loopback, credential-bearing or ambiguous companion addresses", () => {
  const f = fixture();
  for (const companionUrl of ["https://127.0.0.1:54321", "http://localhost:54321", "http://evil.example:54321", "http://user@127.0.0.1:54321", "http://127.0.0.1:54321/path", "http://127.0.0.1:54321/?key=x"]) {
    assert.throws(() => createBrowserToolSession({ ...f.options, companionUrl }), /loopback_companion_required/);
  }
  assert.throws(() => createBrowserToolSession({ ...f.options, platformToken: "bad\r\nvalue" }), /platform_token_required/);
});

test("requires a valid public control nonce and rejects HTTP success without a broker acknowledgement", async () => {
  const f = fixture();
  for (const controlNonce of [undefined, "", "bad nonce", "n".repeat(31)]) {
    assert.throws(() => createBrowserToolSession({ ...f.options, controlNonce }), /companion_nonce_required/);
  }
  const malformed = createBrowserToolSession({ ...f.options, fetchImpl: async () => Response.json({ ok: false, secret: TOKEN }) });
  await assert.rejects(malformed.connect(), /invalid_companion_response/);
});

test("connect is explicit and an empty queue never changes the page", async () => {
  const f = fixture({ noJob: true });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.session.connect(), { connected: true });
  assert.deepEqual(await f.session.prepare(), { phase: "no_job", jobId: null });
  assert.deepEqual(f.calls.map((call) => call.path), ["/connect", "/claim"]);
  assert.equal(f.evaluations.length, 0);
});

test("prepare passes only minimal job data to one page action and never the platform key", async () => {
  const f = fixture();
  assert.equal((await f.session.prepare()).phase, "awaiting_consent");
  assert.equal(f.evaluations.length, 1);
  assert.deepEqual(f.evaluations[0].arg, f.job);
  assert.equal(JSON.stringify(f.evaluations).includes(TOKEN), false);
  assert.equal(f.calls.some((call) => call.path === "/confirm"), false);
});

test("forged page consent cannot substitute for independent user approval", async () => {
  const f = fixture(); f.consent();
  for (const approval of [undefined, {}, { jobId: ID, prompt: f.job.prompt, sideEffectsAccepted: false }]) {
    await assert.rejects(f.session.confirm(approval), /independent_user_approval_required/);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.evaluations.length, 0);
});

test("approval is bound to exact job and prompt before broker confirmation", async () => {
  const f = fixture(); f.consent();
  await assert.rejects(f.session.confirm({ jobId: ID, prompt: "different prompt", sideEffectsAccepted: true }), /approval_job_mismatch/);
  await assert.rejects(f.session.confirm({ jobId: EVALUATION, prompt: f.job.prompt, sideEffectsAccepted: true }), /approval_job_mismatch/);
  assert.equal(f.calls.some((call) => call.path === "/confirm"), false);
});

test("independent approval still requires visible consent and an acknowledged hook", async () => {
  const f = fixture();
  const approval = { jobId: ID, prompt: f.job.prompt, sideEffectsAccepted: true };
  await assert.rejects(f.session.confirm(approval), /visible_consent_and_hook_required/);
  f.consent(); f.setState({ hookReady: false });
  await assert.rejects(f.session.confirm(approval), /visible_consent_and_hook_required/);
  assert.equal(f.calls.some((call) => call.path === "/confirm"), false);
});

test("confirm makes one broker confirmation and one page arm, never native Send", async () => {
  const f = fixture(); f.consent();
  const result = await f.session.confirm({ jobId: ID, prompt: f.job.prompt, sideEffectsAccepted: true });
  assert.equal(result.manualSendRequired, true);
  assert.deepEqual(f.calls.map((call) => call.path), ["/claim", "/confirm"]);
  assert.deepEqual(f.calls[1].body, { jobId: ID });
  assert.equal((await f.session.inspect()).phase, "armed");
  assert.equal(JSON.stringify(f.evaluations).includes(TOKEN), false);
});

test("complete forwards opaque bounded frames once, returning only a sanitized summary", async () => {
  const f = fixture();
  assert.equal((await f.session.complete(ID)).phase, "awaiting_capture");
  f.capture();
  const result = await f.session.complete(ID);
  assert.equal(result.gatewayAccepted, true);
  assert.equal(result.capturedBytes, Buffer.byteLength("fixture stream"));
  assert.equal("frames" in result, false);
  const completed = f.calls.filter((call) => call.path === "/complete");
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0].body, { jobId: ID, id: EVALUATION, frames: "fixture stream" });
  assert.equal((await f.session.inspect()).phase, "finished");
});

test("rejects mismatched and oversized capture before completion", async () => {
  for (const capture of [
    { jobId: EVALUATION, id: EVALUATION, frames: "fixture" },
    { jobId: ID, id: "invalid", frames: "fixture" },
    { jobId: ID, id: EVALUATION, frames: "界".repeat(180000) },
  ]) {
    const f = fixture(); f.capture(capture);
    await assert.rejects(f.session.complete(ID), /invalid_capture/);
    assert.equal(f.calls.some((call) => call.path === "/complete"), false);
  }
});

test("rejected confirmation does not arm, echo error bodies or retry", async () => {
  const f = fixture({ reject: "/confirm" }); f.consent();
  await assert.rejects(f.session.confirm({ jobId: ID, prompt: f.job.prompt, sideEffectsAccepted: true }), (error) => {
    assert.equal(error.message, "companion_rejected_no_retry"); assert.equal(error.status, 409); return true;
  });
  assert.equal(f.calls.filter((call) => call.path === "/confirm").length, 1);
  assert.equal((await f.session.inspect()).phase, "consented");
});

test("control errors and oversized response JSON are bounded and sanitized", async () => {
  for (const response of ["invalid JSON secret", "x".repeat(512 * 1024 + 1)]) {
    const f = fixture({ response });
    await assert.rejects(f.session.prepare(), /invalid_companion_response/);
    assert.equal(f.calls.length, 1);
  }
});

test("abort only sends an allowed code and explicitly cleans matching page state", async () => {
  const f = fixture(); f.consent();
  await assert.rejects(f.session.abort(ID, "secret diagnostic"), /invalid_abort/);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.session.abort(ID)).phase, "failed");
  assert.deepEqual(f.calls[0], { path: "/fail", body: { jobId: ID, code: "disconnected" } });
  assert.equal((await f.session.inspect()).phase, "finished");
  await f.session.disconnect(); await f.session.shutdown();
  assert.deepEqual(f.calls.slice(-2).map((call) => call.path), ["/disconnect", "/shutdown"]);
});
