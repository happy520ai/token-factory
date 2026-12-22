import type { FastifyInstance, FastifyRequest } from "fastify";
import { WebSocket } from "ws";
import { GushCodexError } from "./gush-codex.js";
import type { GushHost } from "./gush-host.js";
import { ccodeSameOrigin } from "./ccode-routes.js";

function bodyObject(request: FastifyRequest): Record<string, unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new GushCodexError("此操作只接受 application/json", 415);
  const raw = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? request.body;
  let body: unknown = raw;
  if (Buffer.isBuffer(body) || typeof body === "string") {
    try { body = body.length ? JSON.parse(body.toString()) : {}; } catch { throw new GushCodexError("请求必须是有效 JSON", 400); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new GushCodexError("请求必须是 JSON 对象", 400);
  return body as Record<string, unknown>;
}

const ID = /^[A-Za-z0-9_-]{32}$/;

export function registerGushRoutes(app: FastifyInstance, options: { host: GushHost; authorize(request: FastifyRequest): string | null; publicOrigin?: string }): void {
  app.addHook("preClose", async () => options.host.close());
  app.register(async (scope) => {
    const owners = new WeakMap<FastifyRequest, string>();
    scope.addHook("preHandler", async (request, reply) => {
      const owner = options.authorize(request);
      if (!owner) return reply.code(401).send({ error: "unauthorized" });
      const websocket = request.headers.upgrade?.toLowerCase() === "websocket";
      if (!ccodeSameOrigin(request, options.publicOrigin, websocket)) return reply.code(403).send({ error: "只允许从当前控制台操作 Gush" });
      owners.set(request, owner);
      reply.headers({ "cache-control": "no-store, max-age=0", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error instanceof GushCodexError) return reply.code(error.status).send({ error: error.message });
      return reply.code(502).send({ error: "Gush 操作未完成，请检查 app-server 与登录状态" });
    });
    const target = (request: FastifyRequest) => {
      const id = (request.params as { id?: string }).id ?? "";
      if (!ID.test(id)) throw new GushCodexError("Gush 会话不存在", 404);
      return { id, owner: owners.get(request)! };
    };
    scope.get("/status", async (request) => options.host.status(owners.get(request)!));
    scope.get("/sessions", async (request) => ({ sessions: options.host.sessionsFor(owners.get(request)!) }));
    scope.post("/sessions", { bodyLimit: 4096 }, async (request, reply) => {
      const body = bodyObject(request);
      const session = await options.host.createSession(owners.get(request)!, {
        title: typeof body.title === "string" ? body.title : undefined,
        cwd: typeof body.cwd === "string" ? body.cwd : undefined,
        model: typeof body.model === "string" ? body.model : undefined,
      });
      return reply.code(201).send(session);
    });
    scope.get("/sessions/:id", async (request) => { const { id, owner } = target(request); return options.host.getSession(owner, id); });
    scope.get("/sessions/:id/events", async (request) => {
      const { id, owner } = target(request);
      const after = Number((request.query as Record<string, unknown>).after ?? 0);
      if (!Number.isFinite(after) || after < 0) throw new GushCodexError("after 必须是非负数字", 400);
      return options.host.events(owner, id, after);
    });
    scope.post("/sessions/:id/prompt", { bodyLimit: 80 * 1024 }, async (request) => {
      const { id, owner } = target(request); const body = bodyObject(request);
      if (typeof body.text !== "string") throw new GushCodexError("缺少 text", 400);
      return options.host.prompt(owner, id, body.text);
    });
    scope.post("/sessions/:id/cancel", { bodyLimit: 1024 }, async (request) => { const { id, owner } = target(request); options.host.cancel(owner, id); return { ok: true }; });
    scope.delete("/sessions/:id", { bodyLimit: 1024 }, async (request) => { const { id, owner } = target(request); options.host.closeSession(owner, id); return { ok: true }; });
    scope.get("/sessions/:id/stream", { websocket: true, preValidation: async (request) => {
      const owner = options.authorize(request); if (!owner) throw new GushCodexError("unauthorized", 401);
      if (!ccodeSameOrigin(request, options.publicOrigin, true)) throw new GushCodexError("只允许同源连接 Gush 事件流", 403);
      const id = (request.params as { id: string }).id; if (!ID.test(id)) throw new GushCodexError("Gush 会话不存在", 404); options.host.getSession(owner, id);
    } }, (socket, request) => {
      const id = (request.params as { id: string }).id; const owner = options.authorize(request)!;
      let dispose: (() => void) | undefined; let heartbeat: ReturnType<typeof setInterval> | undefined; let alive = true;
      const send = (message: unknown) => { if (socket.readyState !== WebSocket.OPEN) return; const body = JSON.stringify(message); if (socket.bufferedAmount + Buffer.byteLength(body) > 1024 * 1024) { socket.close(1008, "consumer too slow"); return; } socket.send(body); };
      const cleanup = () => { dispose?.(); if (heartbeat) clearInterval(heartbeat); };
      socket.on("close", cleanup); socket.on("error", () => { cleanup(); socket.terminate(); }); socket.on("pong", () => { alive = true; });
      try {
        const replay = options.host.events(owner, id); send({ type: "ready", session: options.host.getSession(owner, id), lastSeq: replay.lastSeq });
        for (const event of replay.events) send({ type: "event", event });
        dispose = options.host.subscribe(owner, id, (event) => send({ type: "event", event }));
        heartbeat = setInterval(() => { if (!alive || options.authorize(request) !== owner) { socket.terminate(); cleanup(); return; } alive = false; if (socket.readyState === WebSocket.OPEN) socket.ping(); }, 15_000); heartbeat.unref();
      } catch { send({ type: "error", message: "Gush 事件流不可用" }); socket.close(1008, "stream unavailable"); cleanup(); }
    });
  }, { prefix: "/api/gush" });
}
