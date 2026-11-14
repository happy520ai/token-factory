// Minimal local mocks for gateway integration tests.
// Magpie listens on 13425/13430; Agent2API on 13065.
import { createServer } from "node:http";

function json(res, value, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const magpie = createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (url === "/api/hello") return json(res, { name: "magpie", version: "mock" });
  if (url === "/v1/models") {
    return json(res, { object: "list", data: [{ id: "deepseek/deepseek-v4", owned_by: "mock" }] });
  }
  if (url === "/v1/magpie/usage") {
    return json(res, { requests: 7, tokens: 123, dailyTrend: [{ date: "2026-11-11", requests: 7, tokens: 123 }] });
  }
  if (url.startsWith("/v1/")) {
    const body = await readBody(req);
    const parsed = JSON.parse(body || "{}");
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", model: parsed.model, choices: [{ delta: { content: "MAGPIE:" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", model: parsed.model, choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    return json(res, { id: "mock", object: "chat.completion", model: parsed.model, choices: [{ message: { role: "assistant", content: `MAGPIE:${parsed.model}` } }] });
  }
  if (url.startsWith("/api/providers")) {
    return json(res, { providers: [{ id: "mock-deepseek", name: "Mock DeepSeek", preset: "deepseek", chat: "https://example.test/v1" }] });
  }
  json(res, { ok: true });
});

const agent2api = createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (url === "/health") return json(res, { ok: true });
  if (url === "/v1/models") {
    return json(res, { object: "list", data: [{ id: "gpt-5", owned_by: "pool" }] });
  }
  if (url.startsWith("/api/stats/summary")) {
    return json(res, {
      overview: { requests: 11, successful: 10, tokens: 456 },
      dailyTrend: [{ date: "2026-11-11", requests: 11, successful: 10, tokens: 456 }],
    });
  }
  if (url.startsWith("/api/accounts")) {
    return json(res, {
      list: [{ id: "mock-pool-1", provider: "qoder", name: "Qoder Mock", enabled: true, plan: "pro" }],
    });
  }
  if (url.startsWith("/v1/")) {
    const authorization = req.headers.authorization ?? "";
    if (!authorization.startsWith("Bearer ")) {
      return json(res, { error: { message: "missing pool key" } }, 401);
    }
    const body = await readBody(req);
    const parsed = JSON.parse(body || "{}");
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ id: "pool", object: "chat.completion.chunk", model: parsed.model, choices: [{ delta: { content: "POOL:" } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "pool", object: "chat.completion.chunk", model: parsed.model, choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    return json(res, { id: "pool", object: "chat.completion", model: parsed.model, choices: [{ message: { role: "assistant", content: `POOL:${parsed.model}` } }] });
  }
  json(res, { ok: true });
});

magpie.listen(13425, "127.0.0.1", () => console.log("mock magpie :13425"));
agent2api.listen(13065, "127.0.0.1", () => console.log("mock agent2api :13065"));
