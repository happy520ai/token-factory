import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gushCodexConfig, gushEngineModels, openGushCodexSession, ownerWorkspace, readGushAuthToken, readGushModels, safeWorkspace } from "../src/gush-codex.js";

function fakeServer(root: string): string {
  const script = join(root, "fake-gush.mjs");
  writeFileSync(script, `
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return out({ id: message.id, result: { userAgent: "fake-gush" } });
  if (message.method === "thread/start") return out({ id: message.id, result: { thread: { id: "gush-thread-1" } } });
  if (message.method === "turn/start") {
    out({ id: message.id, result: { turn: { id: "gush-turn-1" } } });
    return out({ method: "turn/completed", params: { threadId: "gush-thread-1", turn: { id: "gush-turn-1", status: "completed", items: [{ type: "agentMessage", text: "GUSH_FAKE_OK" }] } } });
  }
});
`);
  return script;
}

test("Gush config and catalog normalize only Gush models", () => {
  const root = mkdtempSync(join(tmpdir(), "gush-codex-test-"));
  try {
    const auth = join(root, "auth.json");
    writeFileSync(auth, JSON.stringify({ token: "gapp_" + "a".repeat(64) }));
    assert.equal(readGushAuthToken(auth).startsWith("gapp_"), true);
    const models = join(root, "models.json");
    writeFileSync(models, JSON.stringify({ models: [{ id: "gemini-4-neon", name: "Neon", provider: "gush", reasoning: true }, { id: "outside", provider: "other" }, { id: "bad id", provider: "gush" }] }));
    assert.deepEqual(readGushModels(models).map((item) => item.id), ["gemini-4-neon"]);
    assert.equal(gushEngineModels(models)[0]?.id, "gush/gemini-4-neon");
    assert.match(gushCodexConfig("gemini-4-neon"), /base_url = "https:\/\/api\.gush\.cc\/v1"/);
    assert.equal(ownerWorkspace(root, "a") === ownerWorkspace(root, "b"), false);
    assert.throws(() => safeWorkspace(root, "../outside"));
  } finally { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows taskkill may release the child directory after the test */ } }
});

test("Gush app-server JSON-RPC handshake and turn roundtrip stay isolated", async () => {
  const root = mkdtempSync(join(tmpdir(), "gush-codex-roundtrip-"));
  const home = join(root, "home"); const workspace = join(root, "workspace");
  try {
    const script = fakeServer(root);
    const session = await openGushCodexSession({
      binary: process.execPath, codexHome: home, workspace, apiKey: "gapp_" + "b".repeat(64), model: "gemini-4-neon", turnTimeoutMs: 5_000,
      spawnProcess: ((command: string, _args: string[], options: object) => spawn(command, [script], options as never)) as never,
      env: { GUSH_SECRET_MUST_NOT_LEAK: "do-not-pass" },
    });
    try {
      assert.equal(session.threadId, "gush-thread-1");
      const turn = await session.prompt("hello");
      assert.equal(turn.status, "completed");
      assert.equal(turn.text, "GUSH_FAKE_OK");
      const config = readFileSync(join(home, "config.toml"), "utf8");
      assert.match(config, /GUSH_CODEX_TOKEN/);
      assert.doesNotMatch(config, /gapp_/);
    } finally { session.close(); await new Promise((resolve) => setTimeout(resolve, 1_500)); }
  } finally { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows taskkill may release the child directory after the test */ } }
});
