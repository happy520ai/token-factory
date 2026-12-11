import type { FastifyInstance } from "fastify";
import type { PlatformService } from "./service.js";
import { PenguinError, type PenguinConfigInput } from "./penguin.js";

function bodyObject(value: unknown): Record<string, unknown> {
  if (Buffer.isBuffer(value)) value = value.toString("utf8");
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Admin-only setup for the Penguin Go MMSP bridge and its Magpie provider. */
export function registerPenguinRoutes(app: FastifyInstance, service: PlatformService): void {
  app.get("/api/penguin", async () => service.penguinBridge.status());
  app.post("/api/penguin", async (request, reply) => {
    const body = bodyObject(request.body) as PenguinConfigInput;
    try {
      const status = service.penguinBridge.configure({
        apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
        keys: Array.isArray(body.keys) ? body.keys.filter((key): key is string => typeof key === "string") : undefined,
        models: Array.isArray(body.models) ? body.models.filter((model): model is string => typeof model === "string") : undefined,
      });
      await service.penguinBridge.registerProvider();
      service.refreshEngineCatalog();
      return reply.send({ ...status, providerRegistered: true });
    } catch (error) {
      if (error instanceof PenguinError) return reply.code(error.status).send({ error: error.message, code: error.code });
      return reply.code(502).send({ error: "Penguin Go 配置失败" });
    }
  });
}
