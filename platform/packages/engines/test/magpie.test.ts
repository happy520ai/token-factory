import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { MagpieAdapter } from "../src/magpie.js";

/** One in-process Magpie stand-in: web surface on one port, gateway on another. */
interface MockMagpie {
  servers: Server[];
  webPort: number;
  gatewayPort: number;
  requests: Array<{ method: string; path: string; cookie: string | null; body: string | null }>;
}

function mockMagpie(handler: (request: {
  method: string;
  url: URL;
  cookie: string | null;
  body: string | null;
}) => string | Promise<string | void> | void): Promise<MockMagpie> {
  const requests: MockMagpie["requests"] = [];
  const serve = (port: number) =>
    createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
        requests.push({
          method: request.method ?? "GET",
          path: url.pathname + url.search,
          cookie: new Headers(request.headers).get("cookie"),
          body: Buffer.concat(chunks).toString("utf8") || null,
        });
        void Promise.resolve(handler({ method: request.method ?? "GET", url, cookie: new Headers(request.headers).get("cookie"), body: Buffer.concat(chunks).toString("utf8") || null }))
          .then((text) => {
            if (text === undefined) return; // hanging route: never answer
            response.writeHead(200, { "content-type": "application/json" });
            response.end(text);
          })
          .catch(() => {
            response.writeHead(500);
            response.end("{}");
          });
      });
    });
  const web = serve(0);
  const gateway = serve(0);
  return new Promise((resolve) => {
    web.listen(0, "127.0.0.1", () => {
      gateway.listen(0, "127.0.0.1", () => {
        const webPort = (web.address() as AddressInfo).port;
        const gatewayPort = (gateway.address() as AddressInfo).port;
        resolve({
          servers: [web, gateway],
          webPort: webPort ?? 0,
          gatewayPort: gatewayPort ?? 0,
          requests,
        });
      });
    });
  });
}

function adapter(mock: MockMagpie, snapshotTimeoutMs = 10_000): MagpieAdapter {
  return new MagpieAdapter(
    `http://127.0.0.1:${mock.gatewayPort}`,
    `http://127.0.0.1:${mock.webPort}`,
    "web-key",
    snapshotTimeoutMs,
  );
}

function close(mock: MockMagpie): Promise<void> {
  return new Promise((resolve) => {
    let remaining = mock.servers.length;
    for (const server of mock.servers) {
      server.close(() => {
        if (--remaining === 0) resolve();
      });
    }
  });
}

test("magpie accounts: full providers read is bounded, cookie-bound, and maps every protocol", async () => {
  const mock = await mockMagpie(({ url }) => {
    if (url.pathname !== "/api/providers") throw new Error(`unexpected ${url.pathname}`);
    return JSON.stringify({
      providers: [
        {
          id: "p1", name: "Provider One", preset: "chat", host: "upstream.example",
          chat: "/v1/chat", responses: null, anthropic: "/v1/messages", gemini: null, billing: "subscription",
        },
        { id: "p2", name: "Provider Two" },
      ],
    });
  });
  try {
    const accounts = await adapter(mock).accounts();
    assert.equal(mock.requests.length, 1);
    const call = mock.requests[0]!;
    assert.equal(call.method, "GET");
    assert.equal(call.path, "/api/providers");
    assert.equal(call.cookie, `magpie_web_${mock.webPort}=web-key`);
    assert.deepEqual(accounts, [
      {
        engineId: "p1", provider: "magpie", name: "Provider One", enabled: true,
        payload: {
          preset: "chat", host: "upstream.example",
          protocols: { chat: true, responses: false, anthropic: true, gemini: false },
          billing: "subscription",
        },
      },
      {
        engineId: "p2", provider: "magpie", name: "Provider Two", enabled: true,
        payload: {
          preset: undefined, host: undefined,
          protocols: { chat: false, responses: false, anthropic: false, gemini: false },
          billing: undefined,
        },
      },
    ]);
  } finally {
    await close(mock);
  }
});

test("magpie accounts: an empty panel list is authoritative, not a cache miss", async () => {
  const mock = await mockMagpie(() => JSON.stringify({ providers: [] }));
  try {
    assert.deepEqual(await adapter(mock).accounts(), []);
  } finally {
    await close(mock);
  }
});

test("magpie accounts/usage: hung snapshot read settles within the injected budget", async () => {
  const mock = await mockMagpie(() => {
    /* never answer: exercises AbortSignal.timeout on both reads */
  });
  try {
    const magpie = adapter(mock, 300);
    const started = Date.now();
    await assert.rejects(magpie.accounts(), /aborted|timeout/i);
    assert.ok(Date.now() - started < 2_000, "accounts must not outlive its snapshot budget");
    // usage() degrades to null on failure; the budget still bounds it.
    assert.equal(await magpie.usage(), null);
    assert.ok(Date.now() - started < 5_000, "usage must not outlive its snapshot budget");
  } finally {
    await close(mock);
  }
});

test("magpie usage: overview, daily trend and cache tokens map onto the summary", async () => {
  const mock = await mockMagpie(({ url }) => {
    if (url.pathname !== "/v1/magpie/usage") throw new Error(`unexpected ${url.pathname}`);
    return JSON.stringify({
      overview: { requests: 42, successful: 40, tokens: 10_000, cacheHitTokens: 6_000 },
      dailyTrend: [
        { date: "2026-12-06", requests: 20, successful: 19, tokens: 5_000, cacheHitTokens: 3_000 },
        { requests: 7 }, // no date: dropped by the row filter
      ],
    });
  });
  try {
    const usage = await adapter(mock).usage();
    assert.equal(usage?.requests, 42);
    assert.equal(usage?.successes, 40);
    assert.equal(usage?.tokens, 10_000);
    assert.equal(usage?.cacheHitTokens, 6_000);
    assert.equal(usage?.daily.length, 1);
    assert.deepEqual(usage?.daily[0], {
      date: "2026-12-06", engine: "magpie", requests: 20, successes: 19, tokens: 5_000, cacheHitTokens: 3_000,
    });
    assert.equal((usage?.raw as Record<string, unknown>).dailyTrend.length, 2, "raw payload is passed through untouched");
  } finally {
    await close(mock);
  }
});

test("magpie quotas: full mapping (windows, balance, plan, kind, user) is preserved untouched", async () => {
  const mock = await mockMagpie(({ url }) => {
    if (url.pathname !== "/v1/magpie/quotas") throw new Error(`unexpected ${url.pathname}`);
    return JSON.stringify({
      data: [
        {
          provider: "openai", user: "alice@example", alias: "Alice", kind: "api", plan: "team",
          balance: "12.34", error: null,
          windows: [
            { name: "5h", used: 100, remaining: 400, display: "100/500", unlimited: false, unit: "USD", balance: 500, resetsAt: "2026-12-06T18:00:00Z" },
          ],
        },
      ],
    });
  });
  try {
    const quotas = await adapter(mock).quotas();
    assert.deepEqual(mock.requests.map(({ method, path }) => ({ method, path })), [
      { method: "GET", path: "/v1/magpie/quotas?kept=1" },
    ]);
    assert.deepEqual(quotas, [{
      engineId: "openai:alice@example",
      provider: "openai",
      name: "Alice",
      kind: "api",
      plan: "team",
      user: "alice@example",
      balance: "12.34",
      error: undefined,
      windows: [{
        name: "5h",
        used: 100,
        remaining: 400,
        display: "100/500",
        unlimited: false,
        unit: "USD",
        balance: 500,
        resetsAt: Date.parse("2026-12-06T18:00:00Z"),
      }],
    }]);
  } finally {
    await close(mock);
  }
});

test("magpie quota refresh: explicit POST keeps provider/user filters and the 60s budget", async () => {
  const mock = await mockMagpie(({ method, url, body }) => {
    if (url.pathname !== "/v1/magpie/quotas/refresh") throw new Error(`unexpected ${url.pathname}`);
    assert.equal(method, "POST");
    assert.equal(url.searchParams.get("provider"), "openai");
    assert.equal(url.searchParams.get("user"), "alice@example");
    assert.deepEqual(JSON.parse(body ?? "{}"), {});
    return JSON.stringify({ ok: true });
  });
  try {
    const result = await adapter(mock).refreshQuotas("openai", "alice@example");
    assert.deepEqual(result, { ok: true });
  } finally {
    await close(mock);
  }
});

test("magpie state: ?last=1 fast path falls back to the full read only when null", async () => {
  let stateReads = 0;
  const mock = await mockMagpie(({ url }) => {
    if (url.pathname === "/api/state") {
      stateReads++;
      if (url.searchParams.get("last") === "1") {
        return stateReads === 1 ? "null" : JSON.stringify({ profiles: [], agents: [] });
      }
      return JSON.stringify({ profiles: [{ id: "p" }], agents: [], extra: 1 });
    }
    throw new Error(`unexpected ${url.pathname}`);
  });
  try {
    const magpie = adapter(mock);
    const cached = await magpie.state();
    assert.deepEqual(cached.raw, { profiles: [{ id: "p" }], agents: [], extra: 1 });
    assert.equal(stateReads, 2, "first ?last=1 miss must trigger exactly one full read");
    const warm = await magpie.state();
    assert.equal(stateReads, 3, "warm snapshot must skip the full read");
    assert.deepEqual(warm.raw, { profiles: [], agents: [] });
  } finally {
    await close(mock);
  }
});

test("magpie refreshProviderModels: posts saved endpoints with empty key (same as Fetch models)", async () => {
  const mock = await mockMagpie(({ method, url, body }) => {
    if (method === "GET" && url.pathname === "/api/providers") {
      return JSON.stringify({
        providers: [
          {
            id: "xingchi",
            name: "星驰 API",
            chat: "https://api.xingchi.example/v1",
            responses: "",
            anthropic: "",
            gemini: "",
            modelsURL: "",
            insecureTLS: false,
            http1: true,
          },
        ],
      });
    }
    if (method === "POST" && url.pathname === "/api/provider/models") {
      const parsed = JSON.parse(body ?? "{}") as Record<string, unknown>;
      assert.equal(parsed.id, "xingchi");
      assert.equal(parsed.typed, true);
      assert.equal(parsed.key, "");
      assert.equal(parsed.chat, "https://api.xingchi.example/v1");
      assert.equal(parsed.http1, true);
      return JSON.stringify({ count: 3 });
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  });
  try {
    const magpie = adapter(mock);
    const result = await magpie.refreshProviderModels("xingchi");
    assert.deepEqual(result, { count: 3 });
    assert.equal(mock.requests.length, 2);
    const post = mock.requests.find((request) => request.path === "/api/provider/models");
    assert.equal(post?.method, "POST");
    assert.equal(post?.cookie, `magpie_web_${mock.webPort}=web-key`);
  } finally {
    await close(mock);
  }
});
