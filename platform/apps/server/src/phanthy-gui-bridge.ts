import { randomBytes, createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { WebSocket } from "ws";
import { ccodeSameOrigin } from "./ccode-routes.js";

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const CLIENT_MESSAGE_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const MAX_PROMPT_CHARS = 24_000;
const TICKET_TTL = 30_000;

export class PhanthyGuiBridgeError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

interface SidecarSession {
  id: string;
  title?: string;
  createdAt?: string;
  modifiedAt?: string;
  messageCount?: number;
  projectPath?: string;
  projectRoot?: string;
  workDir?: string;
  workDirExists?: boolean;
  permissionMode?: string;
  runtimeProviderId?: string | null;
  runtimeModelId?: string | null;
  [key: string]: unknown;
}

interface SidecarStatus {
  status?: string;
  version?: string;
  uptime?: number;
  [key: string]: unknown;
}

interface TicketRecord { id: string; owner: string; expiresAt: number }

function jsonObject(request: FastifyRequest): Record<string, unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new PhanthyGuiBridgeError(415, "此操作只接受 application/json");
  let body: unknown = (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? request.body;
  if (Buffer.isBuffer(body) || typeof body === "string") {
    try { body = body.length ? JSON.parse(body.toString()) : {}; }
    catch { throw new PhanthyGuiBridgeError(400, "请求必须是有效的 JSON 对象"); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PhanthyGuiBridgeError(400, "请求必须是 JSON 对象");
  return body as Record<string, unknown>;
}

function parseLoopbackUrl(value: string | undefined): URL {
  const raw = value?.trim() || "http://127.0.0.1:50205";
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Phanthy GUI sidecar 地址无效"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Phanthy GUI sidecar 只允许 HTTP(S) 地址");
  if (url.username || url.password || url.search || url.hash) throw new Error("Phanthy GUI sidecar 地址不能包含凭据或查询参数");
  if (url.pathname !== "/" && url.pathname !== "") throw new Error("Phanthy GUI sidecar 地址不能包含路径前缀");
  if (!new Set(["127.0.0.1", "localhost", "[::1]"]).has(url.hostname)) {
    throw new Error("Phanthy GUI sidecar 必须绑定在本机回环地址");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  return url;
}

function sidecarPath(base: URL, path: string): string {
  const prefix = base.pathname ? `${base.pathname}/` : "/";
  return `${prefix.replace(/\/+/g, "/")}${path.replace(/^\/+/, "")}`;
}

function sidecarSessionPath(base: URL, id: string, suffix = ""): string {
  return sidecarPath(base, `/api/sessions/${encodeURIComponent(id)}${suffix}`);
}

function parseSessionId(request: FastifyRequest): string {
  const id = (request.params as { id?: string }).id ?? "";
  if (!SESSION_ID.test(id)) throw new PhanthyGuiBridgeError(404, "会话不存在");
  return id;
}

function ownerKey(owner: string, id: string): string {
  return `${owner}:${id}`;
}

function validateCreateBody(body: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set([
    "workDir", "workspaceKind", "spaceId", "repository", "permissionMode", "agentId",
    "automationPolicy", "managedTaskWorkspace",
  ]);
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new PhanthyGuiBridgeError(400, "不支持自定义命令、参数或凭证");
  if (body.workDir !== undefined && (typeof body.workDir !== "string" || body.workDir.length > 1024 || /[\x00-\x1f\x7f]/.test(body.workDir))) {
    throw new PhanthyGuiBridgeError(400, "工作目录无效");
  }
  if (body.workspaceKind !== undefined && body.workspaceKind !== "space" && body.workspaceKind !== "task") {
    throw new PhanthyGuiBridgeError(400, "工作区类型无效");
  }
  if (body.spaceId !== undefined && (typeof body.spaceId !== "string" || body.spaceId.length > 200)) throw new PhanthyGuiBridgeError(400, "空间标识无效");
  if (body.permissionMode !== undefined && (typeof body.permissionMode !== "string" || body.permissionMode.length > 80)) throw new PhanthyGuiBridgeError(400, "权限模式无效");
  if (body.agentId !== undefined && (typeof body.agentId !== "string" || body.agentId.length > 160)) throw new PhanthyGuiBridgeError(400, "Agent 标识无效");
  if (body.managedTaskWorkspace !== undefined && typeof body.managedTaskWorkspace !== "boolean") throw new PhanthyGuiBridgeError(400, "托管工作区参数无效");
  for (const key of ["repository", "automationPolicy"]) {
    if (body[key] !== undefined && (!body[key] || typeof body[key] !== "object" || Array.isArray(body[key]))) throw new PhanthyGuiBridgeError(400, `${key} 参数无效`);
  }
  return body;
}

function validateClientFrame(value: unknown, allowedModelIds: Set<string> | null): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PhanthyGuiBridgeError(400, "无效的 GUI 会话消息");
  const body = value as Record<string, unknown>;
  if (body.type === "ping" && Object.keys(body).length === 1) return body;
  if (body.type === "set_runtime_config" && Object.keys(body).every((key) => ["type", "providerId", "modelId", "effortLevel", "reasoningKind", "reasoningEffort"].includes(key))) {
    if (body.providerId !== undefined && body.providerId !== null && (typeof body.providerId !== "string" || body.providerId.length > 200)) throw new PhanthyGuiBridgeError(400, "模型提供商标识无效");
    if (typeof body.modelId !== "string" || body.modelId.length === 0 || body.modelId.length > 240 || /[\x00-\x1f\x7f]/.test(body.modelId)) throw new PhanthyGuiBridgeError(400, "模型标识无效");
    if (allowedModelIds && !allowedModelIds.has(body.modelId)) throw new PhanthyGuiBridgeError(400, "模型不在官方目录中，请先刷新模型目录");
    for (const key of ["effortLevel", "reasoningKind", "reasoningEffort"]) if (body[key] !== undefined && (typeof body[key] !== "string" || body[key].length > 80)) throw new PhanthyGuiBridgeError(400, "模型推理参数无效");
    return body;
  }
  if (body.type === "stop_generation" && Object.keys(body).every((key) => ["type", "scope", "serverInstanceId"].includes(key))) {
    for (const key of ["scope", "serverInstanceId"]) if (body[key] !== undefined && (typeof body[key] !== "string" || body[key].length > 200)) throw new PhanthyGuiBridgeError(400, "停止参数无效");
    return body;
  }
  if (body.type === "user_message" && Object.keys(body).every((key) => ["type", "content", "clientMessageId", "deliveryMode"].includes(key))) {
    if (typeof body.content !== "string" || body.content.length === 0 || body.content.length > MAX_PROMPT_CHARS || /\x00/.test(body.content)) throw new PhanthyGuiBridgeError(400, "消息内容无效或过长");
    if (typeof body.clientMessageId !== "string" || !CLIENT_MESSAGE_ID.test(body.clientMessageId)) throw new PhanthyGuiBridgeError(400, "消息标识无效");
    if (body.deliveryMode !== undefined && body.deliveryMode !== "steer") throw new PhanthyGuiBridgeError(400, "消息模式无效");
    return body;
  }
  throw new PhanthyGuiBridgeError(400, "不支持的 GUI 会话消息");
}

export function registerPhanthyGuiRoutes(app: FastifyInstance, options: {
  authorize(request: FastifyRequest): string | null;
  publicOrigin?: string;
  sidecarUrl?: string;
}): void {
  let base: URL;
  try { base = parseLoopbackUrl(options.sidecarUrl); }
  catch (error) {
    const message = error instanceof Error ? error.message : "Phanthy GUI sidecar 地址无效";
    base = new URL("http://127.0.0.1:1");
    app.log.warn(message);
  }
  const owners = new Map<string, Set<string>>();
  const tickets = new Map<string, TicketRecord>();
  let allowedModelIds: Set<string> | null = null;
  let modelsFetchedAt = 0;
  const upstreams = new Set<WebSocket>();
  let closed = false;

  const own = (owner: string, id: string): boolean => owners.get(owner)?.has(id) === true;
  const remember = (owner: string, id: string): void => { let set = owners.get(owner); if (!set) { set = new Set(); owners.set(owner, set); } set.add(id); };
  const forget = (owner: string, id: string): void => { const set = owners.get(owner); set?.delete(id); if (set?.size === 0) owners.delete(owner); };
  const assertOwner = (owner: string, id: string): void => { if (!own(owner, id)) throw new PhanthyGuiBridgeError(404, "会话不存在"); };
  const cleanTickets = (): void => { const now = Date.now(); for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key); };

  const requestSidecar = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    if (closed) throw new PhanthyGuiBridgeError(503, "Phanthy GUI 桥接已关闭");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(new URL(path, base), { ...init, signal: controller.signal, headers: { accept: "application/json", ...(init.headers ?? {}) } });
      const text = await response.text();
      let value: unknown = {};
      try { value = text ? JSON.parse(text) : {}; } catch { value = {}; }
      if (!response.ok) throw new PhanthyGuiBridgeError(response.status >= 500 ? 502 : response.status, "官方 Phanthy GUI 操作未完成");
      return value;
    } catch (error) {
      if (error instanceof PhanthyGuiBridgeError) throw error;
      throw new PhanthyGuiBridgeError(503, "官方 Phanthy GUI sidecar 不可用");
    } finally { clearTimeout(timer); }
  };

  const status = async (owner: string) => {
    try {
      const [health, details, listed] = await Promise.all([
        requestSidecar(sidecarPath(base, "/health")) as Promise<{ status?: string }>,
        requestSidecar(sidecarPath(base, "/api/status")) as Promise<SidecarStatus>,
        requestSidecar(sidecarPath(base, "/api/sessions")) as Promise<{ sessions?: SidecarSession[] }>,
      ]);
      const sessions = (listed.sessions ?? []).filter((session) => typeof session.id === "string" && own(owner, session.id));
      return { ready: health.status === "ok" && details.status === "ok", configured: true, installed: true, version: details.version ?? "PhanthyWork", baseUrl: base.origin, sessions };
    } catch (error) {
      if (error instanceof PhanthyGuiBridgeError && error.statusCode === 503) return { ready: false, configured: true, installed: true, version: "PhanthyWork", baseUrl: base.origin, sessions: [], issues: [error.message] };
      throw error;
    }
  };

  app.addHook("preClose", async () => {
    closed = true;
    for (const socket of upstreams) { try { socket.close(1001, "bridge closing"); } catch { socket.terminate(); } }
    upstreams.clear();
    tickets.clear();
    owners.clear();
  });

  app.register(async (scope) => {
    const requestOwner = (request: FastifyRequest): string => {
      const owner = options.authorize(request);
      if (!owner) throw new PhanthyGuiBridgeError(401, "unauthorized");
      const websocket = request.headers.upgrade?.toLowerCase() === "websocket";
      if (!ccodeSameOrigin(request, options.publicOrigin, websocket)) throw new PhanthyGuiBridgeError(403, "只允许从当前控制台操作 Phanthy GUI");
      return owner;
    };
    scope.addHook("preHandler", async (request, reply) => {
      reply.headers({ "cache-control": "no-store, max-age=0", pragma: "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin" });
      try { requestOwner(request); } catch (error) { const e = error as PhanthyGuiBridgeError; return reply.code(e.statusCode ?? 500).send({ error: e.message }); }
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error instanceof PhanthyGuiBridgeError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(500).send({ error: "Phanthy GUI 桥接操作未完成" });
    });

    scope.get("/status", async (request) => status(requestOwner(request)));
    scope.get("/sessions", async (request) => {
      const owner = requestOwner(request);
      const snapshot = await status(owner);
      return { sessions: snapshot.sessions };
    });
    scope.get("/models", async (request) => {
      requestOwner(request);
      const catalog = await requestSidecar(sidecarPath(base, "/api/models")) as { models?: Array<{ id?: unknown }> };
      if (!Array.isArray(catalog.models)) throw new PhanthyGuiBridgeError(502, "官方 GUI 模型目录格式无效");
      const ids = catalog.models.flatMap((model) => typeof model?.id === "string" && model.id.length <= 240 ? [model.id] : []);
      allowedModelIds = new Set(ids);
      modelsFetchedAt = Date.now();
      return catalog;
    });
    scope.post("/sessions", { bodyLimit: 64 * 1024 }, async (request, reply) => {
      const owner = requestOwner(request);
      const created = await requestSidecar(sidecarPath(base, "/api/sessions"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(validateCreateBody(jsonObject(request))) }) as SidecarSession & { sessionId?: string };
      const id = typeof created?.sessionId === "string" ? created.sessionId : created?.id;
      if (!id || !SESSION_ID.test(id)) throw new PhanthyGuiBridgeError(502, "官方 GUI 返回了无效会话");
      const session = await requestSidecar(sidecarSessionPath(base, id)) as SidecarSession;
      if (!session || typeof session.id !== "string" || session.id !== id) throw new PhanthyGuiBridgeError(502, "官方 GUI 返回了无效会话");
      remember(owner, id);
      return reply.code(201).send(session);
    });
    scope.get("/sessions/:id", async (request) => {
      const owner = requestOwner(request); const id = parseSessionId(request); assertOwner(owner, id);
      return requestSidecar(sidecarSessionPath(base, id));
    });
    scope.get("/sessions/:id/messages", async (request) => {
      const owner = requestOwner(request); const id = parseSessionId(request); assertOwner(owner, id);
      const query = request.query as Record<string, unknown>;
      const params = new URLSearchParams();
      for (const key of ["limit", "before", "retryBilling"]) if (typeof query[key] === "string" && query[key].length <= 200) params.set(key, query[key]);
      return requestSidecar(`${sidecarSessionPath(base, id, "/messages")}${params.size ? `?${params}` : ""}`);
    });
    scope.delete("/sessions/:id", { bodyLimit: 1024 }, async (request) => {
      const owner = requestOwner(request); const id = parseSessionId(request); assertOwner(owner, id);
      await requestSidecar(sidecarSessionPath(base, id), { method: "DELETE" }); forget(owner, id); return { ok: true };
    });
    scope.post("/sessions/:id/ticket", { bodyLimit: 1024 }, async (request) => {
      const owner = requestOwner(request); const id = parseSessionId(request); assertOwner(owner, id);
      const body = jsonObject(request); if (Object.keys(body).length) throw new PhanthyGuiBridgeError(400, "此操作不接受其他参数");
      cleanTickets(); const token = randomBytes(32).toString("base64url"); tickets.set(createHash("sha256").update(token).digest("hex"), { id, owner, expiresAt: Date.now() + TICKET_TTL });
      return { ticket: token, expiresAt: Date.now() + TICKET_TTL };
    });

    scope.get("/sessions/:id/stream", { websocket: true, preValidation: async (request) => {
      const owner = requestOwner(request); const id = parseSessionId(request); assertOwner(owner, id); cleanTickets();
      const query = request.query as Record<string, unknown>; if (Object.keys(query).length > 1 || typeof query.ticket !== "string" || !TICKET.test(query.ticket)) throw new PhanthyGuiBridgeError(401, "终端连接票据无效或已过期");
      const key = createHash("sha256").update(query.ticket).digest("hex"); const found = tickets.get(key);
      if (!found || found.id !== id || found.owner !== owner || found.expiresAt <= Date.now()) throw new PhanthyGuiBridgeError(401, "终端连接票据无效或已过期");
      tickets.delete(key);
    } }, (socket, request) => {
      let upstream: WebSocket | undefined;
      const owner = requestOwner(request); const id = parseSessionId(request);
      const cleanup = () => { if (upstream) upstreams.delete(upstream); };
      const send = (value: unknown) => { if (socket.readyState !== WebSocket.OPEN) return; const payload = JSON.stringify(value); if (socket.bufferedAmount + Buffer.byteLength(payload) > 1024 * 1024) { socket.close(1008, "consumer too slow"); cleanup(); return; } socket.send(payload); };
      try {
        const url = new URL(base.toString()); url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.pathname = sidecarPath(base, `/ws/${encodeURIComponent(id)}`); url.search = "";
        upstream = new WebSocket(url);
        upstreams.add(upstream);
        upstream.on("open", () => send({ type: "bridge_ready", sessionId: id }));
        upstream.on("message", (data, isBinary) => {
          if (isBinary) return;
          try { send(JSON.parse(data.toString())); }
          catch { send({ type: "error", message: "官方 Phanthy GUI 返回了无效事件" }); socket.close(1011, "invalid upstream event"); upstream?.close(); cleanup(); }
        });
        upstream.on("error", () => { send({ type: "error", message: "官方 Phanthy GUI 会话连接失败" }); socket.close(1011, "upstream unavailable"); cleanup(); });
        upstream.on("close", (code, reason) => { send({ type: "bridge_close", code, reason: reason.toString() }); if (socket.readyState === WebSocket.OPEN) socket.close(1000, "upstream closed"); cleanup(); });
        socket.on("message", (data, isBinary) => {
          try {
            if (isBinary) throw new PhanthyGuiBridgeError(400, "GUI 会话仅接受文本消息");
            const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
            const isModelSelection = parsed && typeof parsed === "object" && parsed.type === "set_runtime_config";
            if (isModelSelection && (allowedModelIds === null || Date.now() - modelsFetchedAt > 5 * 60_000)) throw new PhanthyGuiBridgeError(503, "官方模型目录未加载或已过期，请先刷新模型目录");
            const frame = validateClientFrame(parsed, allowedModelIds);
            if (!upstream || upstream.readyState !== WebSocket.OPEN) throw new PhanthyGuiBridgeError(503, "官方 GUI 会话尚未连接");
            upstream.send(JSON.stringify(frame));
          } catch (error) { send({ type: "error", message: error instanceof PhanthyGuiBridgeError ? error.message : "无效的 GUI 会话消息" }); socket.close(1008, "message rejected"); upstream?.close(); cleanup(); }
        });
        socket.on("close", () => { upstream?.close(1000, "client closed"); cleanup(); });
        socket.on("error", () => { upstream?.terminate(); cleanup(); });
      } catch { send({ type: "error", message: "官方 Phanthy GUI 会话连接失败" }); socket.close(1011, "upstream unavailable"); cleanup(); }
    });
  }, { prefix: "/api/phanthy/gui" });
}
