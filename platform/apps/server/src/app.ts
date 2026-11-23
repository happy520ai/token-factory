import { existsSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { authenticateAdmin } from "./auth.js";
import { loadConfig } from "./config.js";
import { handleGatewayForward, handleGatewayModels } from "./gateway.js";
import { handleVoiceGateway } from "./voice-gateway.js";
import { registerControlRoutes } from "./routes.js";
import { PlatformService } from "./service.js";

export interface RunningServer {
  app: ReturnType<typeof Fastify>;
  service: PlatformService;
  address: string;
  close(): Promise<void>;
}

export async function startServer(env: NodeJS.ProcessEnv = process.env): Promise<RunningServer> {
  const config = loadConfig(env);
  const service = PlatformService.create(config, env);
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024, disableRequestLogging: true });

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    reply.code(status).send({ error: error.message });
  });

  // Keep both the parsed body and the exact bytes: the gateway forwards bodies
  // unchanged except for the model field, and image/multipart endpoints must
  // stay byte-for-byte identical.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (request, body, done) => {
    (request as unknown as { rawBody?: Buffer }).rawBody = body as Buffer;
    done(null, body);
  });

  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split("?")[0] ?? "";
    if (!path.startsWith("/api/")) return;
    if (path === "/api/login" || path === "/api/logout" || path === "/api/session" || path === "/api/healthz") return;
    if (!authenticateAdmin(request, service)) {
      reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.get("/api/healthz", async () => ({ ok: true, time: Date.now() }));

  app.all("/gw/*", async (request, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-headers", "authorization, content-type, x-api-key, anthropic-version, anthropic-beta, openai-beta");
    reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    if (request.method === "OPTIONS") {
      reply.code(204).send();
      return;
    }
    const endpoint = request.url.split("?")[0]?.slice(3) ?? "";
    if (endpoint === "/v1/models" && request.method === "GET") {
      await handleGatewayModels(request, reply, service);
      return;
    }
    // 语音模型由控制面直连上游（Rime），不经引擎；非语音模型返回 false 后
    // 照旧走引擎转发，旧路径行为不变。
    if (await handleVoiceGateway(request, reply, service)) return;
    await handleGatewayForward(request, reply, service);
  });

  registerControlRoutes(app, service);

  if (existsSync(join(config.uiDist, "index.html"))) {
    await app.register(fastifyStatic, { root: config.uiDist, prefix: "/" });
    app.setNotFoundHandler((request, reply) => {
      const path = request.url.split("?")[0] ?? "";
      if (path.startsWith("/api/") || path.startsWith("/gw/")) {
        reply.code(404).send({ error: "not found" });
        return;
      }
      reply.sendFile("index.html");
    });
  } else {
    app.get("/", async (_request, reply) => {
      reply.type("text/html; charset=utf-8").send(
        `<!doctype html><html><body style="font-family:system-ui;padding:2rem">
        <h1>Coding Hub</h1><p>The control plane is running, but the UI bundle is missing.</p>
        <p>Run <code>npm run build:ui</code>, then restart.</p>
        <p>Admin token: <code>${service.adminTokenPath}</code></p></body></html>`,
      );
    });
  }

  await service.start();
  const address = await app.listen({ host: config.host, port: config.port });
  service.logger.info("platform", `listening ${address}`);

  return {
    app,
    service,
    address,
    async close() {
      await app.close();
      await service.stop();
    },
  };
}
