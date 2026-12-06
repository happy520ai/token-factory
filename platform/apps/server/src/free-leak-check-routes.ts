import type { FastifyInstance } from "fastify";
import { authenticateAdmin } from "./auth.js";
import { FreeLeakCheck } from "./free-leak-check.js";
import { LeakCheckError } from "./leak-check.js";
import type { PlatformService } from "./service.js";

/** Online lookups are admin-only and deliberately unavailable to model gateway tokens. */
export function registerFreeLeakCheckRoutes(app: FastifyInstance, service: PlatformService, tool: FreeLeakCheck): void {
  const buckets = new Map<string, { startedAt: number; count: number }>();
  for (const action of ["status", "query", "password"] as const) {
    app.all(`/api/leak-check/online/${action}`, { bodyLimit: 2048 }, async (request, reply) => {
      reply.header("cache-control", "no-store").header("pragma", "no-cache").header("x-content-type-options", "nosniff");
      const principal = authenticateAdmin(request, service);
      if (!principal) { reply.code(401).send({ error: "unauthorized" }); return; }
      if (request.url.includes("?")) {
        reply.code(400).send({ error: "请勿将查询、密码或哈希放入 URL；查询仅接受 POST JSON" }); return;
      }
      const method = action === "status" ? "GET" : "POST";
      if (request.method !== method) { reply.header("allow", method).code(405).send({ error: `请使用 ${method}` }); return; }
      if (action === "status") { reply.send(tool.status()); return; }
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) {
        reply.code(415).send({ error: "仅接受 application/json" }); return;
      }
      const raw = request.body;
      if ((Buffer.isBuffer(raw) && raw.byteLength > 2048) || (typeof raw === "string" && Buffer.byteLength(raw) > 2048)) {
        reply.code(413).send({ error: "只支持单条查询，请求体不得超过 2 KB" }); return;
      }
      let body: unknown;
      try { body = Buffer.isBuffer(raw) || typeof raw === "string" ? JSON.parse(raw.toString()) : raw; }
      catch { reply.code(400).send({ error: "请求体必须是有效的 JSON 对象" }); return; }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        reply.code(400).send({ error: "仅接受单个 JSON 对象，不支持批量查询" }); return;
      }
      const input = body as Record<string, unknown>;
      const allowed = action === "password" ? ["prefix", "authorized", "externalConsent"] : ["q", "providers", "authorized", "externalConsent"];
      if (Object.keys(input).some((key) => !allowed.includes(key))) {
        reply.code(400).send({ error: "不接受密码、完整哈希、自定义 URL、导出或其他额外参数" }); return;
      }
      if (input.authorized !== true || input.externalConsent !== true) {
        reply.code(400).send({ error: "必须逐次确认本人或已获授权，并同意所选第三方的数据发送范围" }); return;
      }
      const now = Date.now();
      for (const [key, bucket] of buckets) if (now - bucket.startedAt >= 60_000) buckets.delete(key);
      const key = `${principal.via}:${principal.id}`;
      const bucket = buckets.get(key) ?? { startedAt: now, count: 0 };
      if (bucket.count >= 10 || (!buckets.has(key) && buckets.size >= 10_000)) {
        reply.header("retry-after", "60").code(429).send({ error: "免费在线查询每个凭据每分钟最多 10 次，请稍后重试" }); return;
      }
      bucket.count += 1;
      buckets.set(key, bucket);
      try {
        reply.send(action === "password" ? await tool.password(input.prefix) : await tool.query(input.q, input.providers));
      } catch (error) {
        const status = error instanceof LeakCheckError ? error.statusCode : 502;
        if (status === 429) reply.header("retry-after", "2");
        reply.code(status).send({ error: error instanceof LeakCheckError ? error.message : "在线查询失败，未完成查询；不能视为未命中" });
      }
    });
  }
  app.addHook("onClose", async () => { buckets.clear(); tool.close(); });
}
