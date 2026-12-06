import { test } from "node:test";
import assert from "node:assert/strict";
import { MaiaSessionStore, MAIA_MODELS, MAIA_DEFAULT_MODEL, maiaModelName } from "@coding-hub/engines";

const session = {
  accessToken: "fixture-access-token",
  workspaceId: "0686dc58-7e43-4650-8926-e46ff2ec2d60",
  userId: "00000000-0000-4000-8000-000000000001",
};

function store(): MaiaSessionStore {
  return new MaiaSessionStore();
}

test("MaiaSessionStore: registers, lists and resolves sessions", () => {
  const sessions = store();
  sessions.set("primary", session, { label: "主账号" });
  sessions.set("secondary", { ...session, workspaceId: "0686dc58-7e43-4650-8926-e46ff2ec2d61" });
  assert.equal(sessions.list().length, 2);
  assert.deepEqual(sessions.list()[0], {
    id: "primary",
    label: "主账号",
    workspaceId: session.workspaceId,
  });
  assert.ok(sessions.get("primary"));
  assert.equal(sessions.get("missing"), undefined);
  assert.ok(sessions.default);
});

test("MaiaSessionStore: replacing an id keeps one entry", () => {
  const sessions = store();
  sessions.set("primary", session);
  sessions.set("primary", { ...session, accessToken: "rotated" });
  assert.equal(sessions.list().length, 1);
  assert.equal(sessions.get("primary")!.workspaceId, session.workspaceId);
});

test("MaiaSessionStore: delete reports whether anything was removed", () => {
  const sessions = store();
  sessions.set("primary", session);
  assert.equal(sessions.delete("primary"), true);
  assert.equal(sessions.delete("primary"), false);
  assert.equal(sessions.default, undefined);
});

test("MaiaSessionStore: rejects an invalid session at registration", () => {
  const sessions = store();
  assert.throws(() => sessions.set("bad", { ...session, userId: "nope" }), /workspaceId and userId as UUIDs/);
  assert.throws(() => sessions.set("bad", { ...session, accessToken: "  " }), /accessToken/);
  assert.equal(sessions.list().length, 0);
});

test("MaiaSessionStore: rejects a non-HTTPS base url", () => {
  const sessions = store();
  assert.throws(() => sessions.set("bad", session, { baseUrl: "http://core.getmaia.ai" }), /HTTPS origin/);
});

test("maia-models: names resolve for picker and retired ids", () => {
  assert.equal(maiaModelName("gpt-6.2-sol"), "GPT-6.2 Sol");
  assert.equal(maiaModelName("gpt-6.1-sol"), "GPT-6.1 Sol");
  assert.equal(maiaModelName("nope"), "nope");
  assert.ok(MAIA_DEFAULT_MODEL);
});

test("maia-models: catalog ids are unique and non-empty", () => {
  const ids = MAIA_MODELS.map((model) => model.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => id.length > 0));
  assert.ok(MAIA_MODELS.every((model) => model.group === "large" || model.group === "standard" || model.group === "small"));
});
