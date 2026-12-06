import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
import { installBrowserToolRelay } from "./browser-tool-page.mjs";

const ORIGIN = "https://arena.ai";
const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PREFIX = "arena-browser-relay/";
const hookSource = await readFile(new URL("./page-hook.js", import.meta.url), "utf8");

function page({ origin = ORIGIN, hook = false, frames = 'data: {"ok":true}\n\n' } = {}) {
  let now = 1_800_000_000_000;
  let nextTimer = 0;
  const timers = new Map();
  const shadows = [];
  const messages = [];
  const listeners = new Map();
  const copies = [];
  const requests = [];
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.style = {};
      this.handlers = new Map();
      this.textContent = "";
      this.disabled = false;
      this.checked = false;
    }
    setAttribute(key, value) { this.attributes.set(key, value); }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    attachShadow() { const root = new Element("shadow"); shadows.push(root); return root; }
    addEventListener(type, fn) {
      if (!this.handlers.has(type)) this.handlers.set(type, []);
      this.handlers.get(type).push(fn);
    }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    }
    fire(type, isTrusted = true) {
      for (const fn of this.handlers.get(type) ?? []) fn({ isTrusted });
    }
  }
  const document = {
    documentElement: new Element("html"),
    createElement: (tag) => new Element(tag),
    createTextNode: (text) => ({ textContent: text }),
  };
  const window = {
    location: { origin, href: origin + "/code" },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    postMessage(data, targetOrigin) {
      messages.push({ data, targetOrigin });
      if (targetOrigin === origin) send(data);
    },
    fetch(input, init) {
      requests.push({ input, init });
      return Promise.resolve(new Response(frames, { headers: { "content-type": "text/event-stream" } }));
    },
  };
  function send(data, eventOrigin = origin, source = window) {
    for (const fn of listeners.get("message") ?? []) fn({ source, origin: eventOrigin, data });
  }
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({
    window, document, URL, TextEncoder, TextDecoder,
    navigator: { clipboard: { writeText: async (text) => { copies.push(text); } } },
    Date: Clock,
    setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, at: now + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  if (hook) vm.runInContext(hookSource, context);
  const install = () => vm.runInContext(`(${installBrowserToolRelay.toString()})()`, context);
  const api = () => window.__arenaBrowserToolRelay;
  function nodes() {
    const all = [];
    const visit = (node) => { all.push(node); for (const child of node.children ?? []) visit(child); };
    for (const shadow of shadows) visit(shadow);
    return all;
  }
  function find(tag, text) {
    const matches = nodes().filter((node) => node.tagName === tag.toUpperCase()
      && (text === undefined || node.textContent === text));
    assert.equal(matches.length, 1, `unique ${tag}: ${text ?? ""}`);
    return matches[0];
  }
  const job = (overrides = {}) => ({ id: ID, prompt: "ARENA_GATEWAY_CHECK_OK", deadline: now + 180000, ...overrides });
  function consent() {
    const checkbox = find("input");
    checkbox.checked = true;
    checkbox.fire("change");
    find("button", "确认本次请求（不自动发送）").fire("click");
  }
  function armed() {
    install(); api().begin(job()); consent();
    send({ type: PREFIX + "ready" });
    api().arm(ID);
    send({ type: PREFIX + "armed", jobId: ID });
  }
  return {
    install, api, job, consent, armed, send, find, nodes, messages, requests, copies, document, timers, window,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) { timers.delete(id); timer.fn(); }
      }
    },
    hide() { for (const fn of listeners.get("pagehide") ?? []) fn(); },
  };
}

test("requires exact Arena origin and installs only once without network or UI", () => {
  const wrong = page({ origin: "https://example.com" });
  assert.throws(wrong.install, /arena_origin_required/);
  const p = page();
  p.install();
  const api = p.api();
  p.install();
  assert.equal(p.api(), api);
  assert.equal(api.status().phase, "idle");
  assert.equal(p.document.documentElement.children.length, 0);
  assert.equal(p.requests.length, 0);
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].data.type, PREFIX + "ping");
});

test("validates job shape and rejects secrets, stale deadlines and oversized prompts", () => {
  for (const mutate of [
    { token: "must-not-reach-page" }, { id: "not-a-uuid" }, { prompt: "" },
    { prompt: "x".repeat(100001) }, { deadline: 0 }, { deadline: Infinity },
    { deadline: 1_800_001_000_000 },
  ]) {
    const p = page(); p.install();
    assert.throws(() => p.api().begin(p.job(mutate)), /invalid_job/);
    assert.equal(p.api().status().phase, "idle");
    assert.equal(p.document.documentElement.children.length, 0);
  }
});

test("shows literal read-only prompt, unchecked consent and no automatic submission", () => {
  const p = page(); p.install();
  const prompt = '<img src="https://invalid.example/">';
  p.api().begin(p.job({ prompt }));
  assert.equal(p.find("textarea").value, prompt);
  assert.equal(p.find("textarea").readOnly, true);
  assert.equal(p.find("input").checked, false);
  assert.equal(p.find("button", "确认本次请求（不自动发送）").disabled, true);
  assert.throws(() => p.api().begin(p.job()), /job_already_present/);
  assert.throws(() => p.api().arm(ID), /consent_and_hook_required/);
  assert.equal(p.requests.length, 0);
  assert.equal(p.messages.some(({ data }) => data.type === PREFIX + "arm"), false);
});

test("synthetic consent is ignored and trusted confirmation alone does not arm", () => {
  const p = page(); p.install(); p.api().begin(p.job());
  const checkbox = p.find("input");
  const confirm = p.find("button", "确认本次请求（不自动发送）");
  checkbox.checked = true;
  checkbox.fire("change", false);
  confirm.fire("click", false);
  assert.equal(confirm.disabled, true);
  assert.equal(p.api().status().phase, "awaiting_consent");
  p.consent();
  assert.equal(p.api().status().phase, "consented");
  assert.equal(p.api().status().consentedAt, 1_800_000_000_000);
  assert.throws(() => p.api().arm(ID), /consent_and_hook_required/);
  assert.equal(p.messages.some(({ data }) => data.type === PREFIX + "arm"), false);
  assert.equal(p.requests.length, 0);
});

test("arm and capture require matching origin, source, job and lifecycle", () => {
  const p = page(); p.install(); p.api().begin(p.job()); p.consent();
  p.send({ type: PREFIX + "ready" }, "https://other.example");
  assert.equal(p.api().status().hookReady, false);
  p.send({ type: PREFIX + "ready" });
  assert.throws(() => p.api().arm(OTHER), /job_mismatch/);
  p.api().arm(ID);
  assert.equal(p.api().status().phase, "arming");
  const captured = { type: PREFIX + "capture", jobId: ID, id: OTHER, frames: "valid fixture" };
  p.send(captured);
  assert.equal(p.api().take(ID), null);
  p.send({ type: PREFIX + "armed", jobId: OTHER });
  assert.equal(p.api().status().phase, "arming");
  p.send({ type: PREFIX + "armed", jobId: ID });
  p.send(captured, ORIGIN, {});
  p.send({ ...captured, jobId: OTHER });
  assert.equal(p.api().take(ID), null);
  p.send(captured);
  assert.equal(p.api().status().phase, "captured");
  assert.equal(p.api().take(ID).frames, "valid fixture");
  assert.equal("frames" in p.api().status(), false);
  p.send({ ...captured, frames: "second capture must be ignored" });
  assert.equal(p.api().take(ID).frames, "valid fixture");
  assert.throws(() => p.api().arm(ID), /consent_and_hook_required/);
  assert.equal(p.requests.length, 0);
});

test("capture size is bounded in UTF-8 bytes, not character count", () => {
  const p = page(); p.armed();
  p.send({ type: PREFIX + "capture", jobId: ID, id: OTHER, frames: "界".repeat(180000) });
  assert.equal(p.api().status().phase, "error");
  assert.equal(p.api().status().error, "invalid_stream");
  assert.equal(p.api().take(ID), null);
});

test("unknown error text is never echoed or forwarded as an error code", () => {
  const p = page(); p.armed();
  p.send({ type: PREFIX + "error", jobId: ID, code: "secret error body" });
  assert.equal(p.api().status().error, "invalid_stream");
  assert.equal(JSON.stringify(p.api().status()).includes("secret error body"), false);
});

test("expiry disarms and discards capture without retrying", () => {
  const p = page(); p.armed();
  p.send({ type: PREFIX + "capture", jobId: ID, id: OTHER, frames: "fixture" });
  p.advance(180001);
  assert.equal(p.api().status().phase, "expired");
  assert.throws(() => p.api().take(ID), /job_expired/);
  assert.equal(p.requests.length, 0);
  assert.equal(p.timers.size, 0);
});

test("cancel, page hide, finish and dispose clear state and do not Send", () => {
  const p = page(); p.armed();
  p.find("button", "取消本次请求").fire("click");
  assert.equal(p.api().status().phase, "cancelled");
  p.api().finish(ID);
  assert.equal(p.api().status().jobId, null);
  assert.equal(p.document.documentElement.children.length, 0);
  p.api().begin(p.job());
  p.hide();
  assert.equal(p.api().status().error, "disconnected");
  p.api().dispose();
  assert.equal(p.api(), undefined);
  assert.equal(p.timers.size, 0);
  assert.equal(p.requests.length, 0);
});

test("existing passive hook and tool controller capture a matching fixture exactly once", async () => {
  const p = page({ hook: true });
  p.install(); p.api().begin(p.job()); p.consent(); p.api().arm(ID);
  assert.equal(p.api().status().phase, "armed");
  const original = await p.window.fetch(ORIGIN + "/nextjs-api/stream/post-to-evaluation/" + OTHER, {
    method: "POST", body: JSON.stringify({ userMessage: { content: p.job().prompt } }),
  });
  assert.equal(await original.text(), 'data: {"ok":true}\n\n');
  for (let i = 0; i < 30 && p.api().status().phase !== "captured"; i++) await nextTurn();
  assert.equal(p.api().status().phase, "captured");
  assert.equal(p.api().take(ID).id, OTHER);
  assert.equal(p.api().take(ID).frames, 'data: {"ok":true}\n\n');
  assert.equal(p.requests.length, 1);
  p.api().finish(ID);
});
