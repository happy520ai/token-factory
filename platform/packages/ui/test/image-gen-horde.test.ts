import assert from "node:assert/strict";
import test from "node:test";
import { api, type HordeJobSnapshot } from "../src/api.ts";
import {
  HORDE_POLL_INTERVAL_MS,
  HORDE_SIZES,
  hordeSizes,
  isHordeModel,
  // ImageGenPanel.tsx 里的纯逻辑常量/函数：node --test 经 tsx 加载（JSX 自动转译）。
} from "../src/ImageGenPanel.tsx";

interface RecordedCall {
  path: string | URL;
  init: RequestInit;
}

interface StubResponse {
  ok: boolean;
  status?: number;
  json: () => Promise<unknown>;
}

/** 临时替换 globalThis.fetch，记录每次调用的 path/init，结束后恢复。 */
function stubFetch(handler: (path: string | URL, init: RequestInit) => StubResponse | Promise<StubResponse>) {
  const calls: RecordedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string | URL, init: RequestInit = {}) => {
    calls.push({ path, init });
    return await handler(path, init);
  }) as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("horde helpers: prefix detection and size ladder", () => {
  assert.equal(isHordeModel("aihorde/auto"), true);
  assert.equal(isHordeModel("aihorde/stable-diffusion-xl"), true);
  assert.equal(isHordeModel("pool/raccoon-image"), false);
  assert.equal(isHordeModel(""), false);
  assert.deepEqual(hordeSizes(), ["512x512", "768x768", "1024x1024"]);
  assert.equal(HORDE_SIZES.includes("2048x2048"), false);
  assert.equal(HORDE_POLL_INTERVAL_MS, 5000);
});

test("hordeConfig reads GET /api/image/horde/config", async () => {
  const stub = stubFetch(() => ({ ok: true, json: async () => ({ configured: false, keyMasked: null }) }));
  try {
    const config = await api.hordeConfig();
    assert.deepEqual(config, { configured: false, keyMasked: null });
    assert.equal(stub.calls.length, 1);
    assert.equal(String(stub.calls[0].path), "/api/image/horde/config");
    assert.equal(stub.calls[0].init.method, undefined); // 默认 GET
  } finally {
    stub.restore();
  }
});

test("saveHordeKey posts {apiKey} to /api/image/horde/config and never echoes plaintext", async () => {
  const stub = stubFetch(() => ({ ok: true, json: async () => ({ configured: true, keyMasked: "••••ab12" }) }));
  try {
    const config = await api.saveHordeKey("secret-abc123");
    assert.deepEqual(config, { configured: true, keyMasked: "••••ab12" });
    assert.equal(String(stub.calls[0].path), "/api/image/horde/config");
    assert.equal(stub.calls[0].init.method, "POST");
    const body = JSON.parse(String(stub.calls[0].init.body));
    assert.deepEqual(body, { apiKey: "secret-abc123" });
  } finally {
    stub.restore();
  }
});

test("createHordeJob posts to /api/image/generate and unwraps {ok, job}", async () => {
  const snapshot: HordeJobSnapshot = {
    id: "job-1",
    state: "queued",
    model: "aihorde/auto",
    size: "512x512",
    queue_position: 3,
    wait_time: 120,
  };
  const stub = stubFetch(() => ({ ok: true, status: 202, json: async () => ({ ok: true, job: snapshot }) }));
  try {
    const job = await api.createHordeJob({ model: "aihorde/auto", prompt: "一只猫", size: "512x512" });
    assert.deepEqual(job, snapshot);
    assert.equal(String(stub.calls[0].path), "/api/image/generate");
    assert.equal(stub.calls[0].init.method, "POST");
    assert.deepEqual(JSON.parse(String(stub.calls[0].init.body)), {
      model: "aihorde/auto",
      prompt: "一只猫",
      size: "512x512",
    });
  } finally {
    stub.restore();
  }
});

test("hordeJob polls GET /api/image/jobs/:id and unwraps {job}", async () => {
  const snapshot: HordeJobSnapshot = {
    id: "job 9",
    state: "processing",
    model: "aihorde/auto",
    size: "768x768",
  };
  const stub = stubFetch(() => ({ ok: true, json: async () => ({ job: snapshot }) }));
  try {
    const job = await api.hordeJob("job 9");
    assert.deepEqual(job, snapshot);
    // id 需要编码后拼进路径
    assert.equal(String(stub.calls[0].path), `/api/image/jobs/${encodeURIComponent("job 9")}`);
  } finally {
    stub.restore();
  }
});

test("cancelHordeJob issues DELETE on /api/image/jobs/:id and unwraps {job}", async () => {
  const snapshot: HordeJobSnapshot = {
    id: "job-2",
    state: "cancelled",
    model: "aihorde/auto",
    size: "512x512",
  };
  const stub = stubFetch(() => ({ ok: true, json: async () => ({ job: snapshot }) }));
  try {
    const job = await api.cancelHordeJob("job-2");
    assert.deepEqual(job, snapshot);
    assert.equal(String(stub.calls[0].path), "/api/image/jobs/job-2");
    assert.equal(stub.calls[0].init.method, "DELETE");
  } finally {
    stub.restore();
  }
});

test("horde endpoints surface server errors (no auto retry at api layer)", async () => {
  const stub = stubFetch(() => ({ ok: false, status: 503, json: async () => ({ error: "请先托管 AI Horde API Key" }) }));
  try {
    await assert.rejects(
      () => api.createHordeJob({ model: "aihorde/auto", prompt: "x" }),
      /请先托管 AI Horde API Key/,
    );
    await assert.rejects(() => api.hordeJob("job-1"), /请先托管 AI Horde API Key/);
  } finally {
    stub.restore();
  }
});
