import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = (name) => readFile(new URL(name, root), "utf8");

const manifest = JSON.parse(await read("manifest.json"));
const background = await read("background.js");
const content = await read("content.js");
const pageHook = await read("page-hook.js");
const popupHtml = await read("popup.html");

test("manifest is a minimal MV3 extension scoped to Arena and the fixed loopback gateway", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.action.default_popup, "popup.html");
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(
    [...manifest.host_permissions].sort(),
    ["http://127.0.0.1:8480/*", "https://arena.ai/*"],
  );
  assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
  assert.equal(manifest.content_security_policy.extension_pages.includes("unsafe-inline"), false);
});

test("content scripts are static and isolated to the exact Arena origin", () => {
  assert.equal(Array.isArray(manifest.content_scripts), true);
  assert.equal(manifest.content_scripts.length, 2);
  for (const entry of manifest.content_scripts) {
    assert.deepEqual(entry.matches, ["https://arena.ai/*"]);
    assert.equal(entry.all_frames, false);
  }
  const hook = manifest.content_scripts.find((entry) => entry.js.includes("page-hook.js"));
  const isolated = manifest.content_scripts.find((entry) => entry.js.includes("content.js"));
  assert.equal(hook.world, "MAIN");
  assert.equal(hook.run_at, "document_start");
  assert.equal(isolated.world, "ISOLATED");
  assert.equal(isolated.run_at, "document_idle");
  assert.equal(manifest.web_accessible_resources, undefined);
});

test("popup uses an external script and no inline script", () => {
  assert.match(popupHtml, /<script src="popup\.js" defer><\/script>/);
  const inlineScripts = popupHtml.match(/<script(?![^>]*\bsrc=)[^>]*>/gi);
  assert.equal(inlineScripts, null);
});

test("credentials never appear in page or isolated content code", () => {
  for (const [name, source] of [["content.js", content], ["page-hook.js", pageHook]]) {
    assert.equal(/chrome\.storage/.test(source), false, `${name} must not touch extension storage`);
    assert.equal(/Bearer\s/i.test(source), false, `${name} must not contain gateway credentials`);
    assert.equal(/relayState/.test(source), false, `${name} must not reference the relay state key`);
    assert.equal(/127\.0\.0\.1:8480/.test(source), false, `${name} must not call the gateway`);
  }
  assert.equal(/document\.cookie/.test(pageHook), false);
  assert.equal(/document\.cookie/.test(content), false);
});

test("service worker stores the relay credential only in session storage", () => {
  assert.match(background, /chrome\.storage\.session/);
  assert.match(background, /setAccessLevel/);
  assert.equal(/chrome\.storage\.(local|sync)/.test(background), false);
  assert.match(background, /http:\/\/127\.0\.0\.1:8480/);
});

test("page hook never contains replay, eval, cookie or header-forwarding helpers", () => {
  assert.equal(/\beval\s*\(/.test(pageHook), false);
  assert.equal(/\bnew\s+Function\s*\(/.test(pageHook), false);
  assert.equal(/document\.cookie|headers\.get\(\s*["']cookie["']|["']cookie["']\s*:/i.test(pageHook), false);
  assert.equal(/authorization/i.test(pageHook), false);
  assert.equal(/location\.assign|location\.href\s*=|window\.open\s*\(/.test(pageHook), false);
});
