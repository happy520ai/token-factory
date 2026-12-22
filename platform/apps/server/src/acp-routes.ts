import type { FastifyInstance, FastifyRequest } from "fastify";
import { WebSocket } from "ws";
import { AcpError, type AcpHost } from "./acp-host.js";
import { ccodeSameOrigin } from "./ccode-routes.js";

function jsonObject(request: FastifyRequest): Record<string, unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new AcpError(415, "此操作只接受 application/json");
  let body: unknown = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? request.body;
  if (Buffer.isBuffer(body) || typeof body === "string") {
    try { body = body.length ? JSON.parse(body.toString()) : {}; }
    catch { throw new AcpError(400, "请求必须是有效的 JSON 对象"); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AcpError(400, "请求必须是 JSON 对象");
  return body as Record<string, unknown>;
}

/** ACP 会话 id 直接进 URL，限定字符集避免路径歧义。 */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function registerAcpRoutes(app: FastifyInstance, options: {
  host: AcpHost;
  authorize(request: FastifyRequest): string | null;
  publicOrigin?: string;
  prefix?: string;
}): void {
  const { host } = options;
  app.addHook("preClose", async () => { await host.close(); });
  app.register(async (scope) => {
    const owners = new WeakMap<FastifyRequest, string>();
    scope.addHook("preHandler", async (request, reply) => {
      reply.headers({
        "cache-control": "no-store, max-age=0", pragma: "no-cache", "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin",
      });
      const owner = options.authorize(request);
      if (!owner) return reply.code(401).send({ error: "unauthorized" });
      const websocket = request.headers.upgrade?.toLowerCase() === "websocket";
      if (!ccodeSameOrigin(request, options.publicOrigin, websocket)) return reply.code(403).send({ error: "只允许从当前控制台操作 ACP 会话" });
      owners.set(request, owner);
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error instanceof AcpError) return reply.code(error.status).send({ error: error.message });
      const status = error && typeof error === "object" && "statusCode" in error ? (error as { statusCode?: number }).statusCode : undefined;
      // Agent 的原始报错可能带上游地址或环境变量：只回笼统失败，细节看会话 error 事件。
      return reply.code(typeof status === "number" && status >= 400 && status < 500 ? status : 502)
        .send({ error: "ACP 操作未完成，请检查 Agent 与模型凭证状态" });
    });
    const target = (request: FastifyRequest) => {
      const id = (request.params as { id?: string }).id ?? "";
      if (!SESSION_ID.test(id)) throw new AcpError(404, "会话不存在");
      return { id, owner: owners.get(request)! };
    };

    scope.get("/status", async (request) => host.status());
    scope.get("/sessions", async (request) => ({ sessions: host.sessionsFor(owners.get(request)!) }));
    scope.post("/sessions", { bodyLimit: 4096 }, async (request, reply) => {
      const body = jsonObject(request);
      const title = typeof body.title === "string" ? body.title : undefined;
      const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
      const approval = body.approval === "allow" ? "allow" : "deny";
      const session = await host.createSession(owners.get(request)!, { title, cwd, approval });
      if (request.raw.aborted || reply.raw.destroyed) { host.closeSession(session.owner, session.id); return; }
      return reply.code(201).send(session);
    });
    scope.get("/sessions/:id", async (request) => {
      const { id, owner } = target(request);
      return host.getSession(owner, id);
    });
    scope.get("/sessions/:id/events", async (request) => {
      const { id, owner } = target(request);
      const query = request.query as Record<string, unknown>;
      const after = Number(query.after ?? 0);
      if (!Number.isFinite(after) || after < 0) throw new AcpError(400, "after 必须是非负数字");
      return host.events(owner, id, after);
    });
    scope.post("/sessions/:id/prompt", { bodyLimit: 80 * 1024 }, async (request) => {
      const { id, owner } = target(request);
      const body = jsonObject(request);
      if (typeof body.text !== "string") throw new AcpError(400, "缺少 text");
      return host.prompt(owner, id, body.text);
    });
    scope.post("/sessions/:id/cancel", { bodyLimit: 1024 }, async (request) => {
      const { id, owner } = target(request);
      host.cancel(owner, id);
      return { ok: true };
    });
    scope.delete("/sessions/:id", { bodyLimit: 1024 }, async (request) => {
      const { id, owner } = target(request);
      host.closeSession(owner, id);
      return { ok: true };
    });

    // 事件流：/api/acp 不在 pre-auth 清单里，所以升级前已通过管理员鉴权。
    scope.get("/sessions/:id/stream", {
      websocket: true,
      preValidation: async (request) => {
        const owner = options.authorize(request);
        if (!owner) throw new AcpError(401, "unauthorized");
        if (!ccodeSameOrigin(request, options.publicOrigin, true)) throw new AcpError(403, "只允许同源连接 ACP 事件流");
        const id = (request.params as { id: string }).id;
        if (!SESSION_ID.test(id)) throw new AcpError(404, "会话不存在");
        host.getSession(owner, id);
      },
    }, (socket, request) => {
      const { id, owner } = target(request);
      let unsubscribe: (() => void) | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let alive = true;
      const send = (message: unknown) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const payload = JSON.stringify(message);
        if (socket.bufferedAmount + Buffer.byteLength(payload) > 1024 * 1024) { socket.close(1008, "consumer too slow"); cleanup(); return; }
        socket.send(payload);
      };
      const cleanup = () => { unsubscribe?.(); if (heartbeat) clearInterval(heartbeat); };
      socket.on("close", cleanup);
      socket.on("error", () => { cleanup(); socket.terminate(); });
      socket.on("pong", () => { alive = true; });
      try {
        const replay = host.events(owner, id, 0);
        send({ type: "ready", session: host.getSession(owner, id), lastSeq: replay.lastSeq });
        for (const event of replay.events) send({ type: "event", event });
        unsubscribe = host.subscribe(owner, id, (event) => send({ type: "event", event }));
        heartbeat = setInterval(() => {
          if (!alive || options.authorize(request) !== owner) { socket.terminate(); cleanup(); return; }
          alive = false;
          if (socket.readyState === WebSocket.OPEN) socket.ping();
        }, 15_000);
        heartbeat.unref();
      } catch (error) {
        send({ type: "error", message: error instanceof AcpError ? error.message : "ACP 事件流连接未完成" });
        socket.close(1008, "stream unavailable");
        cleanup();
      }
    });
  }, { prefix: options.prefix ?? "/api/acp" });
}
