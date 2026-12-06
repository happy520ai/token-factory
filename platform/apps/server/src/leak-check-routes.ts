import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authenticateAdmin, authenticateGateway, type Principal } from "./auth.js";
import { LeakCheck, LeakCheckError } from "./leak-check.js";
import type { PlatformService } from "./service.js";
import { FreeLeakCheck } from "./free-leak-check.js";
import { registerFreeLeakCheckRoutes } from "./free-leak-check-routes.js";

export function createLeakCheckRoutes(service: PlatformService, tool: LeakCheck, online: FreeLeakCheck = new FreeLeakCheck()) {
  // 只保留短期的 Token/会话计数，不保存查询值、查询类型或结果。
  const buckets = new Map<string, { startedAt: number; count: number }>();
  function consume(principal: Principal): boolean {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (now - bucket.startedAt >= 60_000) buckets.delete(key);
    }
    const key = `${principal.via}:${principal.id}`;
    const bucket = buckets.get(key) ?? { startedAt: now, count: 0 };
    if (bucket.count >= 30 || (!buckets.has(key) && buckets.size >= 10_000)) return false;
    bucket.count += 1;
    buckets.set(key, bucket);
    return true;
  }

  async function respond(request: FastifyRequest, reply: FastifyReply, principal: Principal, action: "status" | "query" | "masking") {
    reply.header("cache-control", "no-store").header("pragma", "no-cache").header("x-content-type-options", "nosniff");
    if (request.url.includes("?")) {
      reply.code(400).send({ error: "请勿将个人信息放入 URL；查询仅接受 POST JSON 请求体" });
      return;
    }
    if (action === "status") {
      if (request.method !== "GET") {
        reply.header("allow", "GET").code(405).send({ error: "请使用 GET 获取工具状态" });
        return;
      }
      reply.send(await tool.status());
      return;
    }
    if (request.method !== "POST") {
      reply.header("allow", "POST").code(405).send({ error: "查询仅接受 POST JSON 请求体" });
      return;
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
      reply.code(415).send({ error: "查询仅接受 application/json" });
      return;
    }
    const raw = request.body;
    if ((Buffer.isBuffer(raw) && raw.byteLength > 2048) || (typeof raw === "string" && Buffer.byteLength(raw) > 2048)) {
      reply.code(413).send({ error: "只支持单条查询，请求体不得超过 2 KB" });
      return;
    }
    let body: unknown;
    try {
      body = Buffer.isBuffer(raw) || typeof raw === "string" ? JSON.parse(raw.toString()) : raw;
    } catch {
      reply.code(400).send({ error: "请求体必须是有效的 JSON 对象" });
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      reply.code(400).send({ error: "请求体必须是单个 JSON 对象" });
      return;
    }
    const input = body as Record<string, unknown>;
    if (input.authorized !== true) {
      reply.code(400).send({ error: "请确认仅查询本人信息或已获授权的信息，并传入 authorized: true" });
      return;
    }
    if (Object.keys(input).some((key) => !["q", "type", "authorized"].includes(key))) {
      reply.code(400).send({ error: "不支持批量、未脱敏输出或自定义查询参数" });
      return;
    }
    if (!consume(principal)) {
      reply.header("retry-after", "60").code(429).send({ error: "每个凭据每分钟最多查询 30 次，请稍后重试" });
      return;
    }
    try {
      const result = await tool.query(input.q);
      if (action === "masking") {
        reply.header("x-leak-check-truncated", String(result.truncated));
        reply.header("x-leak-check-records", String(result.recordCount));
        reply.send(result.fields);
      } else {
        reply.send(result);
      }
    } catch (error) {
      reply.code(error instanceof LeakCheckError ? error.statusCode : 503).send({
        error: error instanceof LeakCheckError ? error.message : "本地查询失败，请检查数据源配置",
      });
    }
  }

  function register(app: FastifyInstance) {
    registerFreeLeakCheckRoutes(app, service, online);
    for (const action of ["status", "query"] as const) {
      app.all(`/api/leak-check/${action}`, { bodyLimit: 2048 }, async (request, reply) => {
        reply.header("cache-control", "no-store");
        const principal = authenticateAdmin(request, service);
        if (!principal) { reply.code(401).send({ error: "unauthorized" }); return; }
        await respond(request, reply, principal, action);
      });
    }
    app.addHook("onClose", async () => { buckets.clear(); await tool.close(); });
  }

  async function handleGateway(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    const path = request.url.split("?")[0] ?? "";
    if (path !== "/gw/leak-check" && !path.startsWith("/gw/leak-check/")) return false;
    reply.header("cache-control", "no-store");
    const principal = authenticateGateway(request, service);
    if (!principal || principal.via !== "token") {
      reply.code(401).send({ error: "网关工具需要有效的网关 Token，不接受管理员会话 Cookie" });
      return true;
    }
    if (!tool.gatewayEnabled) {
      reply.code(403).send({ error: "隐私查询的网关访问默认关闭；管理员确认 Token 授权范围后可设置 CODING_HUB_LEAK_CHECK_GATEWAY=1" });
      return true;
    }
    const action = path === "/gw/leak-check/status" ? "status"
      : path === "/gw/leak-check/query" ? "query"
      : path === "/gw/leak-check/dig/masking" ? "masking" : null;
    if (!action) { reply.code(404).send({ error: "unknown leak-check endpoint" }); return true; }
    await respond(request, reply, principal, action);
    return true;
  }

  return { register, handleGateway };
}
