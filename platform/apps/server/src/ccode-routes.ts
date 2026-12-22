import type { FastifyInstance, FastifyRequest } from "fastify";
import { WebSocket } from "ws";
import { CCodeError, type CCodeManager, type CCodeEvent } from "./ccode.js";

function jsonObject(request: FastifyRequest): Record<string, unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new CCodeError("此操作只接受 application/json", 415);
  let body: unknown = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? request.body;
  if (Buffer.isBuffer(body) || typeof body === "string") {
    try { body = body.length ? JSON.parse(body.toString()) : {}; }
    catch { throw new CCodeError("请求必须是有效的 JSON 对象"); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new CCodeError("请求必须是 JSON 对象");
  return body as Record<string, unknown>;
}

export function ccodeSameOrigin(request: Pick<FastifyRequest, "headers" | "protocol">, publicOrigin?: string, requireOrigin = false): boolean {
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (origin === undefined) return !requireOrigin;
  try {
    const parsed = new URL(origin);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.origin !== origin) return false;
    const expected = publicOrigin ? new URL(publicOrigin).origin : `${request.protocol}://${request.headers.host}`;
    return parsed.origin === expected;
  } catch { return false; }
}

export function registerCCodeRoutes(app: FastifyInstance, options: {
  manager: CCodeManager;
  authorize(request: FastifyRequest): string | null;
  publicOrigin?: string;
  prefix?: string;
}): void {
  const { manager } = options;
  // Logout must invalidate already-upgraded sockets and outstanding tickets too.
  app.addHook("onRequest", async (request) => {
    if (request.method !== "POST" || request.url.split("?")[0] !== "/api/logout") return;
    if (!ccodeSameOrigin(request, options.publicOrigin)) return;
    const owner = options.authorize(request);
    if (owner) manager.stopOwner(owner);
  });
  app.addHook("preClose", async () => { manager.close(); });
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
      if (!ccodeSameOrigin(request, options.publicOrigin, websocket)) return reply.code(403).send({ error: "只允许从当前控制台操作 CCode 终端" });
      owners.set(request, owner);
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error instanceof CCodeError) return reply.code(error.statusCode).send({ error: error.message });
      // Runtime failures can contain an upstream request or environment: never echo them.
      const status = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
      return reply.code(typeof status === "number" && status >= 400 && status < 500 ? status : 500)
        .send({ error: "CCode 操作未完成，请检查客户端安装和托管账号状态" });
    });
    const target = (request: FastifyRequest) => {
      const id = (request.params as { id?: string }).id ?? "";
      if (!/^[A-Za-z0-9_-]{32}$/.test(id)) throw new CCodeError("会话不存在", 404);
      return { id, owner: owners.get(request)! };
    };
    const emptyBody = (request: FastifyRequest) => {
      if (Object.keys(jsonObject(request)).length) throw new CCodeError("此操作不接受凭证或其他参数");
    };
    scope.get("/status", async (request) => manager.status(owners.get(request)!));
    scope.post("/connect", { bodyLimit: 1024 }, async (request) => {
      emptyBody(request);
      await manager.connect(owners.get(request)!);
      return { ok: true };
    });
    scope.post("/sessions", { bodyLimit: 2048 }, async (request, reply) => {
      const owner = owners.get(request)!;
      const session = await manager.create(owner, jsonObject(request));
      if (request.raw.aborted || reply.raw.destroyed) { manager.stop(session.id, owner); return; }
      return reply.code(201).send(session);
    });
    scope.post("/sessions/:id/ticket", { bodyLimit: 1024 }, async (request) => {
      emptyBody(request);
      const { id, owner } = target(request);
      return manager.ticket(id, owner);
    });
    scope.delete("/sessions/:id", { bodyLimit: 1024 }, async (request) => {
      // DELETE intentionally has no body; requests with extra options are rejected.
      if (request.body !== undefined && request.body !== null) emptyBody(request);
      const { id, owner } = target(request);
      manager.stop(id, owner);
      return { ok: true };
    });
    scope.get("/sessions/:id/terminal", {
      websocket: true,
      preValidation: async (request) => {
        const owner = options.authorize(request);
        if (!owner) throw new CCodeError("unauthorized", 401);
        if (!ccodeSameOrigin(request, options.publicOrigin, true)) throw new CCodeError("只允许同源终端连接", 403);
        const id = (request.params as { id: string }).id;
        const query = request.query as Record<string, unknown>;
        if (Object.keys(query).length !== 1 || typeof query.ticket !== "string") throw new CCodeError("终端连接票据无效或已过期", 401);
        manager.consumeTicket(id, owner, query.ticket);
      },
    }, (socket, request) => {
      const { id, owner } = target(request);
      let attachment: ReturnType<CCodeManager["attach"]> | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let alive = true;
      let messageWindow = Date.now();
      let messageCount = 0;
      const cleanup = () => { attachment?.dispose(); if (heartbeat) clearInterval(heartbeat); };
      const send = (message: CCodeEvent | { type: "ready"; session: unknown } | { type: "error"; message: string }) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const payload = JSON.stringify(message);
        if (socket.bufferedAmount + Buffer.byteLength(payload) > 1024 * 1024) { socket.close(1008, "terminal consumer too slow"); cleanup(); return; }
        socket.send(payload);
      };
      socket.on("close", cleanup);
      socket.on("error", () => { cleanup(); socket.terminate(); });
      socket.on("pong", () => { alive = true; });
      socket.on("message", (data, isBinary) => {
        try {
          if (options.authorize(request) !== owner) throw new CCodeError("登录已失效，请重新登录", 401);
          if (isBinary) throw new CCodeError("终端仅接受文本消息");
          const now = Date.now();
          if (now - messageWindow >= 1000) { messageWindow = now; messageCount = 0; }
          if (++messageCount > 160) throw new CCodeError("终端消息过于频繁", 429);
          let parsed: unknown;
          try { parsed = JSON.parse(data.toString()); } catch { throw new CCodeError("无效的终端消息"); }
          manager.input(id, owner, parsed);
        } catch (error) {
          send({ type: "error", message: error instanceof CCodeError ? error.message : "终端输入未完成" });
          socket.close(1008, "terminal input rejected");
          cleanup();
        }
      });
      try {
        attachment = manager.attach(id, owner, (event) => {
          send(event);
          if (event.type === "exit") { socket.close(1000, "session exited"); cleanup(); }
        });
        send({ type: "ready", session: attachment.session });
        if (attachment.replay) send({ type: "output", data: attachment.replay });
        if (attachment.session.status === "exited") {
          send({ type: "exit", exitCode: attachment.session.exitCode });
          socket.close(1000, "session exited"); cleanup(); return;
        }
        heartbeat = setInterval(() => {
          if (!alive || options.authorize(request) !== owner) { socket.terminate(); cleanup(); return; }
          alive = false;
          if (socket.readyState === WebSocket.OPEN) socket.ping();
        }, 15_000);
        heartbeat.unref();
      } catch (error) {
        send({ type: "error", message: error instanceof CCodeError ? error.message : "终端连接未完成" });
        socket.close(1008, "terminal unavailable"); cleanup();
      }
    });
  }, { prefix: options.prefix ?? "/api/ccode" });
}
