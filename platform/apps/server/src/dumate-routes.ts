import type { FastifyInstance } from "fastify";
import type { PlatformService } from "./service.js";
import { DumateError, type DumateConfigInput } from "./dumate.js";

function bodyObject(value: unknown): Record<string, unknown> {
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Admin-only setup for the encrypted DuMate bridge and its Magpie provider. */
export function registerDumateRoutes(app: FastifyInstance, service: PlatformService): void {
  app.get("/api/dumate", async () => service.dumateBridge.status());
  app.post("/api/dumate", async (request, reply) => {
    const body = bodyObject(request.body) as DumateConfigInput;
    try {
      const status = await service.dumateBridge.configure(body);
      service.refreshEngineCatalog();
      return reply.send(status);
    } catch (error) {
      if (error instanceof DumateError) return reply.code(error.status).send({ error: error.message, code: error.code });
      return reply.code(502).send({ error: "百度搭子配置失败" });
    }
  });
}
