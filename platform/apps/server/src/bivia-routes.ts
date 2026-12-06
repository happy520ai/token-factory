import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { maskKey } from "./voice.js";
import { BIVIA_API_BASE } from "./bivia.js";
import type { PlatformService } from "./service.js";

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  try {
    const body = (request as unknown as { rawBody?: Buffer }).rawBody ?? (Buffer.isBuffer(request.body) ? request.body : null);
    const parsed: unknown = body ? JSON.parse(body.toString("utf8")) : request.body;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Administrator-only Bivia key management. The API never returns envelopes. */
export function registerBiviaControlRoutes(app: FastifyInstance, service: PlatformService): void {
  app.get("/api/bivia/keys", async () => ({
    keys: service.store.listBiviaKeys().map(({ envelope: _envelope, ...key }) => key),
    baseUrl: BIVIA_API_BASE,
    endpoints: ["boolean", "choice", "decide", "score", "set", "span", "extract", "ground", "ds", "v1/systemone", "models", "capabilities"],
  }));

  app.post("/api/bivia/keys", async (request, reply) => {
    const body = bodyOf(request);
    const raw = Array.isArray(body.keys) ? body.keys : body.keys != null ? [body.keys] : [];
    const plaintexts = [...new Set(raw.flatMap((item) => String(item).split(/\r?\n/)).map((item) => item.trim()).filter(Boolean))];
    if (plaintexts.length === 0) return reply.code(400).send({ error: "key required" });
    const existing = new Set<string>();
    for (const key of service.store.listBiviaKeys()) {
      try { existing.add(service.secrets.decrypt(key.envelope)); } catch { /* keep unreadable legacy records isolated */ }
    }
    const duplicates = plaintexts.filter((plaintext) => existing.has(plaintext)).length;
    const added = plaintexts.filter((plaintext) => !existing.has(plaintext)).map((plaintext) => {
      const record = service.store.addBiviaKey({
        label: `Bivia #${service.store.listBiviaKeys().length + 1}`,
        masked: maskKey(plaintext),
        envelope: service.secrets.encrypt(plaintext),
      });
      const { envelope: _envelope, ...safe } = record;
      return safe;
    });
    if (added.length) {
      service.logger.info("bivia", `录入 ${added.length} 把决策 API 密钥`);
      service.store.addEvent("info", "bivia", `录入 ${added.length} 把决策 API 密钥`);
    }
    return { added, duplicates };
  });

  app.post("/api/bivia/keys/enable", async (request, reply) => {
    const body = bodyOf(request);
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || typeof body.enabled !== "boolean") return reply.code(400).send({ error: "id and enabled required" });
    if (!service.store.listBiviaKeys().some((key) => key.id === id)) return reply.code(404).send({ error: "key not found" });
    service.store.setBiviaKeyEnabled(id, body.enabled);
    return { ok: true };
  });

  app.delete("/api/bivia/keys/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!service.store.listBiviaKeys().some((key) => key.id === id)) return reply.code(404).send({ error: "key not found" });
    service.store.removeBiviaKey(id);
    return { ok: true };
  });
}
