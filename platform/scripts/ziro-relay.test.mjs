import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Fake upstream + relay wiring. Env must be set before importing the relay module
// because the module reads ZIRO_RELAY_UPSTREAM at import time.
const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ziro-relay-test-"));
const logFile = path.join(tmpDir, "relay.log");

let upstreamMode = "normal";
const upstream = http.createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (upstreamMode === "echo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ received: body }));
      return;
    }
    if (upstreamMode === "json502") {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "UPSTREAM_ERROR", type: "server_error", code: "UPSTREAM_ERROR" } }));
      return;
    }
    if (upstreamMode === "cf524") {
      res.writeHead(524, { "content-type": "text/html" });
      res.end("<html>524 timeout</html>");
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("response.created", { type: "response.created", sequence_number: 1, response: { id: "resp_1" } });
    send("response.queued", { type: "response.queued", sequence_number: 2 });
    if (upstreamMode === "prematureEof") {
      res.end();
      return;
    }
    if (upstreamMode === "prematureDestroy") {
      res.socket?.setNoDelay?.(true);
      setTimeout(() => {
        res.socket?.destroy();
      }, 20);
      return;
    }
    if (upstreamMode === "earlyError") {
      send("error", { type: "error", error: { type: "server_error", code: "UPSTREAM_ERROR", message: "上游推理节点临时异常，请稍后重试。" } });
      res.end();
      return;
    }
    send("response.output_text.delta", { type: "response.output_text.delta", sequence_number: 3, delta: "hello" });
    if (upstreamMode === "lateError") {
      send("error", { type: "error", error: { type: "server_error", code: "UPSTREAM_ERROR", message: "上游推理节点临时异常，请稍后重试。" } });
      res.end();
      return;
    }
    send("response.completed", { type: "response.completed", sequence_number: 4, response: { id: "resp_1", status: "completed" } });
    res.end();
  });
});

upstream.listen(0, "127.0.0.1");
await new Promise((resolve) => upstream.once("listening", resolve));
const upstreamPort = upstream.address().port;

process.env.ZIRO_RELAY_UPSTREAM = `http://127.0.0.1:${upstreamPort}`;
process.env.ZIRO_RELAY_LOG = logFile;
process.env.ZIRO_RELAY_PROXY = "direct";

const { createRelayServer, connectViaProxyList, parseProxyList } = await import("./ziro-relay.mjs");
const relay = createRelayServer();
relay.listen(0, "127.0.0.1");
await new Promise((resolve) => relay.once("listening", resolve));
const relayPort = relay.address().port;

function post(body = { model: "gpt-6-astra", input: "hi", stream: true }, port = relayPort) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/v1/responses", method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test" } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

test.after(() => {
  relay.closeAllConnections?.();
  upstream.closeAllConnections?.();
  relay.close();
  upstream.close();
});

test("normal SSE stream passes through unchanged", async () => {
  upstreamMode = "normal";
  const r = await post();
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/event-stream/);
  assert.match(r.text, /"delta":"hello"/);
  assert.match(r.text, /response\.completed/);
  assert.doesNotMatch(r.text, /network_error_retryable/);
});

test("early SSE error has its code rewritten to network_error_retryable", async () => {
  upstreamMode = "earlyError";
  const r = await post();
  assert.equal(r.status, 200);
  assert.match(r.text, /network_error_retryable/);
  assert.doesNotMatch(r.text, /"code":"UPSTREAM_ERROR"/);
  assert.match(r.text, /response\.created/);
});

test("premature EOF before content emits synthetic network_error_retryable SSE frame", async () => {
  upstreamMode = "prematureEof";
  const r = await post();
  assert.equal(r.status, 200);
  assert.match(r.text, /response\.created/);
  assert.match(r.text, /network_error_retryable/);
});

test("premature socket destroy before content emits synthetic network_error_retryable SSE frame", async () => {
  upstreamMode = "prematureDestroy";
  const r = await post();
  assert.equal(r.status, 200);
  assert.match(r.text, /response\.created/);
  assert.match(r.text, /network_error_retryable/);
});

test("error after content started is NOT rewritten", async () => {
  upstreamMode = "lateError";
  const r = await post();
  assert.equal(r.status, 200);
  assert.match(r.text, /"code":"UPSTREAM_ERROR"/);
  assert.doesNotMatch(r.text, /network_error_retryable/);
});

test("non-SSE HTTP 502 JSON error passes through with same status", async () => {
  upstreamMode = "json502";
  const r = await post();
  assert.equal(r.status, 502);
  assert.match(r.text, /UPSTREAM_ERROR/);
});

test("Cloudflare 524 HTML error is normalized to 502", async () => {
  upstreamMode = "cf524";
  const r = await post();
  assert.equal(r.status, 502);
  assert.match(r.text, /524 timeout/);
});

test("proxy CONNECT tunnel forwards full request body and falls back from dead primary proxy", async () => {
  // Spin up a minimal HTTP CONNECT proxy server
  const connectProxy = http.createServer();
  connectProxy.on("connect", (req, clientSocket, head) => {
    const [host, portStr] = req.url.split(":");
    const serverSocket = net.connect(Number(portStr), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) serverSocket.write(head);
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    serverSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => serverSocket.destroy());
  });
  connectProxy.listen(0, "127.0.0.1");
  await new Promise((resolve) => connectProxy.once("listening", resolve));
  const proxyPort = connectProxy.address().port;

  // Find a closed port for dead primary proxy
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const deadPort = probe.address().port;
  probe.close();

  const target = new URL(`http://fake-remote.example:${upstreamPort}`);
  // Since fake-remote.example is not loopback, connectViaProxyList tries deadPort -> proxyPort
  // Our connectProxy connects to fake-remote.example:upstreamPort? Let's rewrite host in proxy to 127.0.0.1
  connectProxy.removeAllListeners("connect");
  connectProxy.on("connect", (req, clientSocket, head) => {
    const [, portStr] = req.url.split(":");
    const serverSocket = net.connect(Number(portStr), "127.0.0.1", () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) serverSocket.write(head);
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    serverSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => serverSocket.destroy());
  });

  const proxiedRelay = createRelayServer({
    upstream: `http://fake-remote.example:${upstreamPort}`,
    proxyList: [`http://127.0.0.1:${deadPort}`, `http://127.0.0.1:${proxyPort}`],
  });
  proxiedRelay.listen(0, "127.0.0.1");
  await new Promise((resolve) => proxiedRelay.once("listening", resolve));

  try {
    upstreamMode = "echo";
    const payload = { hello: "ziro", big: "x".repeat(4096) };
    const r = await post(payload, proxiedRelay.address().port);
    assert.equal(r.status, 200);
    const parsed = JSON.parse(r.text);
    assert.deepEqual(JSON.parse(parsed.received), payload);

    // Confirm connectViaProxyList reports the working proxy as via
    const conn = await connectViaProxyList(target, [`http://127.0.0.1:${deadPort}`, `http://127.0.0.1:${proxyPort}`], 3000);
    assert.equal(conn.via, `proxy:127.0.0.1:${proxyPort}`);
    conn.socket.destroy();
  } finally {
    proxiedRelay.closeAllConnections?.();
    connectProxy.closeAllConnections?.();
    proxiedRelay.close();
    connectProxy.close();
  }
});

test("parseProxyList parses default and custom chains", () => {
  assert.deepEqual(parseProxyList("http://127.0.0.1:7895, http://127.0.0.1:7897, direct"), [
    "http://127.0.0.1:7895",
    "http://127.0.0.1:7897",
    "direct",
  ]);
  assert.deepEqual(parseProxyList("none"), ["direct"]);
});

test("health endpoint responds ok", async () => {
  const text = await new Promise((resolve, reject) => {
    http
      .get({ hostname: "127.0.0.1", port: relayPort, path: "/__relay/health" }, (res) => {
        let t = "";
        res.on("data", (c) => (t += c));
        res.on("end", () => resolve(t));
      })
      .on("error", reject);
  });
  const j = JSON.parse(text);
  assert.equal(j.ok, true);
  assert.ok(Array.isArray(j.proxies));
});

test("relay log recorded REWRITE and REWRITE_ABORT lines with real status", async () => {
  const log = readFileSync(logFile, "utf8");
  assert.match(log, /REWRITE POST \/v1\/responses 200 code=UPSTREAM_ERROR -> network_error_retryable/);
  assert.match(log, /REWRITE_ABORT POST \/v1\/responses 200 reason=premature_eof -> network_error_retryable/);
  assert.match(log, /PASS POST \/v1\/responses 502 type=application\/json/);
});
