import { test } from "node:test";
import assert from "node:assert/strict";
import { SecretBox, Store } from "@coding-hub/core";
import { MaiaSessionStore } from "@coding-hub/engines";
import { MaiaAuthManager } from "../src/maia-auth.js";

const WORKSPACE = "0686dc58-7e43-4650-8926-e46ff2ec2d60";
const USER = "00000000-0000-4000-8000-000000000001";
const ANON = "fixture-anon-key";

function fixture() {
  const values = new Map<string, string>();
  const store = {
    kvGet: (key: string) => values.get(key) ?? null,
    kvSet: (key: string, value: string) => { values.set(key, value); },
  } as unknown as Store;
  const secretBox = new SecretBox("a".repeat(64));
  const sessions = new MaiaSessionStore();
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown>; headers: Headers }> = [];
  let refreshCount = 0;
  const response = (body: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(body), { status, headers });
  const fetcher: typeof globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";
    let body: Record<string, unknown> | undefined;
    if (typeof init.body === "string") body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, method, ...(body ? { body } : {}), headers });

    if (url === "https://app.test/") {
      return new Response(`<script>window.__MAIA_ENV__={"ANON_KEY":"${ANON}"}</script>`, { status: 200 });
    }
    if (url.includes("grant_type=password")) {
      if (body?.email !== "owner@example.com" || body?.password !== "correct-password") {
        return response({ code: 400, error_code: "invalid_credentials", msg: "Invalid login credentials" }, 400);
      }
      return response({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600, user: { id: USER, email: "owner@example.com" } });
    }
    if (url.includes("grant_type=refresh_token")) {
      refreshCount++;
      assert.equal(body?.refresh_token, refreshCount === 1 ? "refresh-1" : "refresh-2");
      return response({ access_token: `access-${refreshCount + 1}`, refresh_token: `refresh-${refreshCount + 1}`, expires_in: 3600, user: { id: USER } });
    }
    if (url === `https://core.test/workspaces/${WORKSPACE}/me`) {
      assert.equal(headers.get("authorization"), "Bearer access-1");
      return response({ workspace: { id: WORKSPACE }, membership: { role: "OWNER" } });
    }
    return response({ error: "not found" }, 404);
  };
  const manager = new MaiaAuthManager(store, secretBox, sessions, {
    settingsUrl: "https://app.test/",
    authUrl: "https://sb.test",
    coreUrl: "https://core.test",
    fetch: fetcher,
    clientOptions: { webSocket: () => { throw new Error("network must not be used in this test"); } },
  });
  return { values, store, secretBox, sessions, calls, fetcher, manager, refreshCount: () => refreshCount };
}

test("MaiaAuthManager: performs normal Supabase email login and validates selected workspace", async () => {
  const f = fixture();
  try {
    const account = await f.manager.login({ email: "owner@example.com", password: "correct-password", workspaceId: WORKSPACE });
    assert.equal(account.id, USER);
    assert.equal(account.workspaceId, WORKSPACE);
    assert.equal(account.connected, true);
    assert.ok(f.sessions.get(USER));
    const passwordCall = f.calls.find((call) => call.url.includes("grant_type=password"))!;
    assert.equal(passwordCall.headers.get("apikey"), ANON);
    assert.deepEqual(passwordCall.body, { email: "owner@example.com", password: "correct-password" });
    assert.ok(f.calls.some((call) => call.url === `https://core.test/workspaces/${WORKSPACE}/me`));
  } finally {
    f.manager.close();
  }
});

test("MaiaAuthManager: rejects invalid credentials without retaining the account", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.manager.login({ email: "owner@example.com", password: "wrong", workspaceId: WORKSPACE }), /login rejected credentials/);
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.sessions.list().length, 0);
  } finally {
    f.manager.close();
  }
});

test("MaiaAuthManager: encrypts persisted refresh token and never stores access token", async () => {
  const f = fixture();
  try {
    await f.manager.login({ email: "owner@example.com", password: "correct-password", workspaceId: WORKSPACE });
    const raw = f.values.get("maia:accounts:v1")!;
    assert.ok(raw.startsWith("v1:"), "settings are encrypted with SecretBox");
    assert.ok(!raw.includes("refresh-1"));
    assert.ok(!raw.includes("access-1"));
    const plain = JSON.parse(f.secretBox.decrypt(raw)) as { accounts: Array<Record<string, unknown>> };
    const encryptedRefresh = String(plain.accounts[0]!.encryptedRefreshToken);
    assert.equal(f.secretBox.decrypt(encryptedRefresh), "refresh-1");
    assert.ok(!JSON.stringify(plain).includes("access-1"), "access token remains memory-only");
    assert.ok(!JSON.stringify(plain).includes("refresh-1"), "refresh token is encrypted within the settings envelope");
  } finally {
    f.manager.close();
  }
});

test("MaiaAuthManager: refresh rotates credentials and replaces the live client", async () => {
  const f = fixture();
  try {
    await f.manager.login({ email: "owner@example.com", password: "correct-password", workspaceId: WORKSPACE });
    await f.manager.refresh(USER);
    assert.equal(f.refreshCount(), 1);
    assert.equal(f.manager.list()[0]!.connected, true);
    const persisted = JSON.parse(f.secretBox.decrypt(f.values.get("maia:accounts:v1")!)) as { accounts: Array<Record<string, unknown>> };
    const encryptedRefresh = String(persisted.accounts[0]!.encryptedRefreshToken);
    assert.equal(f.secretBox.decrypt(encryptedRefresh), "refresh-2");
    assert.ok(!JSON.stringify(persisted).includes("access-2"));
  } finally {
    f.manager.close();
  }
});

test("MaiaAuthManager: refresh-token restore survives process recreation", async () => {
  const f = fixture();
  const first = f.manager;
  await first.login({ email: "owner@example.com", password: "correct-password", workspaceId: WORKSPACE });
  first.close();
  const restoredSessions = new MaiaSessionStore();
  const restored = new MaiaAuthManager(f.store, f.secretBox, restoredSessions, {
    settingsUrl: "https://app.test/",
    authUrl: "https://sb.test",
    coreUrl: "https://core.test",
    fetch: f.fetcher,
    clientOptions: { webSocket: () => { throw new Error("network must not be used in this test"); } },
  });
  try {
    await restored.initialize();
    assert.equal(f.refreshCount(), 1);
    assert.equal(restored.list()[0]!.id, USER);
    assert.ok(restoredSessions.get(USER));
  } finally {
    restored.close();
  }
});

test("MaiaAuthManager: workspace validation failure prevents account creation", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.manager.login({ email: "owner@example.com", password: "correct-password", workspaceId: "00000000-0000-4000-8000-000000000099" }), /workspace validation failed/);
    assert.equal(f.manager.list().length, 0);
  } finally {
    f.manager.close();
  }
});

test("MaiaAuthManager: delete removes encrypted persisted account", async () => {
  const f = fixture();
  try {
    await f.manager.login({ email: "owner@example.com", password: "correct-password", workspaceId: WORKSPACE });
    assert.equal(await f.manager.delete(USER), true);
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.sessions.list().length, 0);
    assert.deepEqual(JSON.parse(f.secretBox.decrypt(f.values.get("maia:accounts:v1")!)).accounts, []);
  } finally {
    f.manager.close();
  }
});
