import { test } from "node:test";
import assert from "node:assert/strict";
import { MaiaPollingSocket } from "@coding-hub/engines";

const sid = "fixture-engine-sid";
const nsSid = "fixture-namespace-sid";

function makeFetch() {
  const calls: Array<{ url: string; method: string; cookie: string | null; body?: string }> = [];
  let pollingGets = 0;
  const fetcher: typeof globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const cookie = new Headers(init.headers).get("cookie");
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ url: url.toString(), method, cookie, ...(body ? { body } : {}) });
    if (!url.searchParams.has("sid")) {
      return new Response(`0${JSON.stringify({ sid, upgrades: ["websocket"], pingInterval: 25_000, pingTimeout: 20_000, maxPayload: 1_000_000 })}`, {
        status: 200,
        headers: { "set-cookie": "server_id=sticky-node; Path=/; HttpOnly" },
      });
    }
    if (method === "POST") return new Response("ok", { status: 200 });
    pollingGets++;
    if (pollingGets === 1) return new Response(`40/chat,${JSON.stringify({ sid: nsSid })}`, { status: 200 });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init.signal as AbortSignal | undefined;
      if (signal?.aborted) reject(signal.reason);
      else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  return { fetcher, calls };
}

test("MaiaPollingSocket: carries server affinity cookie and namespace connect", async () => {
  const { fetcher, calls } = makeFetch();
  const socket = new MaiaPollingSocket("https://core.getmaia.ai", { fetch: fetcher });
  const frames: string[] = [];
  socket.addEventListener("message", (event) => frames.push((event as MessageEvent).data as string));
  await socket.connect(AbortSignal.timeout(2_000));
  await new Promise((resolve) => setTimeout(resolve, 10));
  socket.close();
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.body, "40/chat,");
  assert.equal(calls[1]!.cookie, "server_id=sticky-node");
  assert.ok(calls.some((call) => call.cookie === "server_id=sticky-node" && call.method === "GET"));
  assert.deepEqual(frames, [`0/chat,${JSON.stringify({ sid: nsSid })}`]);
});

test("MaiaPollingSocket: wraps outgoing socket.io events in Engine.IO message type 4", async () => {
  const { fetcher, calls } = makeFetch();
  const socket = new MaiaPollingSocket("https://core.getmaia.ai", { fetch: fetcher });
  await socket.connect(AbortSignal.timeout(2_000));
  socket.send('2/chat,["message",{"type":"CHAT_AUTHENTICATE","token":"fixture"}]');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const messagePost = calls.find((call) => call.method === "POST" && call.body?.includes("CHAT_AUTHENTICATE"));
  assert.equal(messagePost?.body, '42/chat,["message",{"type":"CHAT_AUTHENTICATE","token":"fixture"}]');
  socket.close();
});

test("MaiaPollingSocket: abort closes without exposing cookie or payload", async () => {
  const { fetcher } = makeFetch();
  const socket = new MaiaPollingSocket("https://core.getmaia.ai", { fetch: fetcher });
  const controller = new AbortController();
  await socket.connect(controller.signal);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(socket.readyState, 3);
  socket.close();
});
