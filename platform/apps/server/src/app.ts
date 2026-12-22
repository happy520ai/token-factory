import { existsSync } from "node:fs";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { CCodeManager } from "./ccode.js";
import { createCCodeRuntime } from "./ccode-runtime.js";
import { createPhanthyCliRuntime } from "./phanthy-cli-runtime.js";
import { registerPhanthyGuiRoutes } from "./phanthy-gui-bridge.js";
import { registerGushRoutes } from "./gush-routes.js";
import { registerCCodeRoutes } from "./ccode-routes.js";
import { AcpHost } from "./acp-host.js";
import { createAcpLauncher } from "./acp-launch.js";
import { registerAcpRoutes } from "./acp-routes.js";
import { createPhanthyAcpLauncher } from "./phanthy-acp-launch.js";
import { authenticateAdmin, bearerToken, SESSION_COOKIE } from "./auth.js";
import { createWebLoginBrowser } from "./web-login-browser.js";
import { createWebLoginEngine } from "./web-login-engine.js";
import { WebLoginManager } from "./web-login.js";
import { registerWebLoginRoutes } from "./web-login-routes.js";
import { loadConfig } from "./config.js";
import { handleGatewayForward, handleGatewayModels, rejectUnpublishedAccountModel } from "./gateway.js";
import { handleArenaGateway } from "./arena-gateway.js";
import { handleMaiaGateway } from "./maia-gateway.js";
import { handleVoiceGateway } from "./voice-gateway.js";
import { handleVibeGateway } from "./vibe-gateway.js";
import { handleDoubaoCliGateway } from "./doubao-cli-gateway.js";
import { handleBiviaGateway } from "./bivia-gateway.js";
import { handleDumateGateway } from "./dumate-gateway.js";
import { handlePenguinGateway } from "./penguin-gateway.js";
import { handleHordeGateway } from "./image-horde-gateway.js";
import { handleKeyruoCodexGateway } from "./keyruo-codex-gateway.js";
import { handleGushGateway } from "./gush-gateway.js";
import { handlePhanthyGateway } from "./phanthy-gateway.js";
import { createLeakCheckRoutes } from "./leak-check-routes.js";
import { LeakCheck } from "./leak-check.js";
import { FreeLeakCheck } from "./free-leak-check.js";
import { registerControlRoutes } from "./routes.js";
import { registerPairing } from "./pairing.js";
import { isPreAuthPath } from "./pre-auth.js";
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
  const leakCheck = new LeakCheck({
    dataDir: config.dataDir,
    dbPath: env.CODING_HUB_LEAK_CHECK_DB,
    gatewayEnabled: env.CODING_HUB_LEAK_CHECK_GATEWAY === "1",
  });
  const leakCheckRoutes = createLeakCheckRoutes(service, leakCheck, new FreeLeakCheck({
    xonPersonalUse: env.CODING_HUB_XON_PERSONAL_USE !== "0",
  }));
  // A long agent session easily outgrows a fixed ceiling: measured 2026-12-07,
  // a 星驰 turn arrived at 21,025,540 bytes — 54 KB over the old hard 20 MiB —
  // and died in the parser, so the gateway never saw it and the ledger stayed
  // empty. The limit is now configurable and its rejection is logged.
  const bodyLimitMiB = config.requestBodyLimitMiB ?? 64;
  const app = Fastify({ logger: false, bodyLimit: bodyLimitMiB * 1024 * 1024, disableRequestLogging: true });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status === 413) {
      const declared = Number(request.headers["content-length"] ?? 0) || 0;
      service.logger.warn(
        "gateway",
        `body-limit ${request.method} ${request.url.split("?")[0]}: ${declared || "unknown"} bytes exceeds ${bodyLimitMiB} MiB — raise PLATFORM_REQUEST_BODY_LIMIT_MIB or start a shorter session`,
      );
      reply.code(413).send({
        error: `请求体超过网关 ${bodyLimitMiB} MiB 上限${declared ? `（本次 ${(declared / 1048576).toFixed(1)} MiB）` : ""}；请新开会话或调大 PLATFORM_REQUEST_BODY_LIMIT_MIB`,
        code: "request_too_large",
      });
      return;
    }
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
    if (isPreAuthPath(path)) return;
    if (!authenticateAdmin(request, service)) {
      reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.get("/api/healthz", async () => ({ ok: true, service: "coding-hub", time: Date.now() }));

  app.all("/gw/*", async (request, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-headers", "authorization, content-type, x-api-key, x-session-id, anthropic-version, anthropic-beta, openai-beta, prefer");
    reply.header("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    reply.header("access-control-expose-headers", "x-image-job-id");
    if (request.method === "OPTIONS") {
      reply.code(204).send();
      return;
    }
    const endpoint = request.url.split("?")[0]?.slice(3) ?? "";
    if (endpoint === "/v1/models" && request.method === "GET") {
      await handleGatewayModels(request, reply, service);
      return;
    }
    if (rejectUnpublishedAccountModel(request, reply, service)) return;
    // Phanthy 的受限文本聊天通过官方 GUI loopback 协议桥接；只认唯一发布模型。
    if (await handlePhanthyGateway(request, reply, service, env.PLATFORM_PHANTHY_GUI_SIDECAR_URL)) return;
    // Arena 评估走直连上游（独立 client，不是引擎）；未命中返回 false，
    // 其余请求保持原有引擎转发路径不变。
    if (await handleArenaGateway(request, reply, service)) return;
    // MAIA 是直连上游（socket.io 私有协议，无 API key）；未命中返回 false，
    // 其余请求保持原有引擎转发路径不变。
    if (await handleMaiaGateway(request, reply, service)) return;
    // 语音模型由控制面直连上游（Rime），不经引擎；非语音模型返回 false 后
    // 照旧走引擎转发，旧路径行为不变。
    if (await handleVoiceGateway(request, reply, service)) return;
    if (await handleDumateGateway(request, reply, service)) return;
    if (await handlePenguinGateway(request, reply, service)) return;
    if (await handleBiviaGateway(request, reply, service)) return;
    if (await handleHordeGateway(request, reply, service)) return;
    if (await handleVibeGateway(request, reply, service)) return;
    // 豆包工作官方 CLI：同样只认显式 doubao-cli/ 命名空间，未命中返回 false。
    if (await handleDoubaoCliGateway(request, reply, service)) return;
    // KeyRuo 只放行官方 Codex 交互式客户端：这条入口用真实 Codex app-server，
    // 仅开 keyruo-codex/ 命名空间；未命中返回 false，其它模型照旧走引擎。
    if (await handleKeyruoCodexGateway(request, reply, service)) return;
    if (service.gushHost && await handleGushGateway(request, reply, service)) return;
    if (await leakCheckRoutes.handleGateway(request, reply)) return;
    await handleGatewayForward(request, reply, service);
  });

  await app.register(fastifyWebsocket, { options: { maxPayload: 32 * 1024, perMessageDeflate: false } });
  const ccode = new CCodeManager(createCCodeRuntime(service));
  const phanthyCli = new CCodeManager(createPhanthyCliRuntime({ platformRoot: config.platformRoot, dataDir: config.dataDir, env }));
  // 托管 CLI / ACP 会话的 owner 派生规则：管理员 Token 或登录 Cookie 各成一路，
  // 换凭证即换 owner，旧会话不会被新凭证接管。
  const ownerOf = (request: FastifyRequest): string | null => {
    const principal = authenticateAdmin(request, service);
    if (!principal) return null;
    const cookie = request.headers.cookie?.split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
    const credential = principal.via === "token" ? bearerToken(request) : cookie;
    if (!credential) return null;
    return createHmac("sha256", service.sessionSecret).update(`${principal.via}:${principal.id}:${credential}`).digest("hex");
  };
  registerCCodeRoutes(app, {
    manager: ccode,
    publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN,
    authorize: ownerOf,
  });
  registerCCodeRoutes(app, {
    manager: phanthyCli,
    publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN,
    authorize: ownerOf,
    prefix: "/api/phanthy/cli",
  });
  // 官方 PhanthyWork GUI 回环协议桥接：仅转发官方 sidecar 自己使用的会话 REST/WS，
  // 不读取凭据、不提取进程内存、不伪造上游鉴权；默认仅接受 127.0.0.1:50205。
  registerPhanthyGuiRoutes(app, {
    publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN,
    authorize: ownerOf,
    sidecarUrl: env.PLATFORM_PHANTHY_GUI_SIDECAR_URL,
  });
  registerGushRoutes(app, { host: service.gushHost, publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN, authorize: ownerOf });
  // ACP Host：托管 Nuwax 自带的 ACP Agent（stdio JSON-RPC），模型走 Nuwax 模型代理。
  // 未完成 OAuth 授权时 /api/acp/status 会返回未配置原因，不影响其它功能。
  const acpLauncher = createAcpLauncher(env, config.dataDir);
  const acp = new AcpHost({
    launch: (owner, input) => acpLauncher.launch(owner, input),
    workspaceRoot: join(config.dataDir, "acp-workspace"),
    authMethodId: env.PLATFORM_ACP_AUTH_METHOD?.trim() || undefined,
    idleMinutes: Number(env.PLATFORM_ACP_IDLE_MINUTES ?? 30) || 30,
    maxSessionsPerOwner: Number(env.PLATFORM_ACP_MAX_SESSIONS ?? 4) || 4,
    logger: {
      info: (channel, message) => service.logger.info(channel, message),
      warn: (channel, message) => service.logger.warn(channel, message),
    },
  });
  registerAcpRoutes(app, {
    host: acp,
    publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN,
    authorize: ownerOf,
  });
  // Phanthy 官方 CLI 提供 ACP over stdio；不读取凭据，也不触碰私有上游 API。
  const phanthyLauncher = createPhanthyAcpLauncher(env);
  const phanthyAcp = new AcpHost({
    launch: (owner, input) => phanthyLauncher.launch(owner, input),
    workspaceRoot: env.PLATFORM_PHANTHY_ACP_WORKSPACE?.trim() || join(config.dataDir, "phanthy-acp-workspace"),
    ownerWorkspace: true,
    authMethodId: env.PLATFORM_PHANTHY_ACP_AUTH_METHOD?.trim() || "opencode-login",
    envAllowlist: ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "SystemRoot", "WINDIR"],
    idleMinutes: Number(env.PLATFORM_PHANTHY_ACP_IDLE_MINUTES ?? 30) || 30,
    maxSessionsPerOwner: Number(env.PLATFORM_PHANTHY_ACP_MAX_SESSIONS ?? 4) || 4,
    logger: {
      info: (channel, message) => service.logger.info(channel, message),
      warn: (channel, message) => service.logger.warn(channel, message),
    },
  });
  registerAcpRoutes(app, {
    host: phanthyAcp,
    publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN,
    authorize: ownerOf,
    prefix: "/api/phanthy/acp",
  });
  registerControlRoutes(app, service);
  // 手机扫码登录：桌面版与可信局域网的「免 Token 登录」入口。
  //
  // 端口是惰性打开的——只有真的点了「生成二维码」才会起一个独立的局域网
  // 监听，二维码过期后自动关闭；不点就完全不监听。因此默认开着不构成暴露面，
  // 但服务器形态仍建议关掉，只在桌面形态启用（见 apps/desktop/main.js）。
  registerPairing(app, service, (env.PLATFORM_PAIRING ?? "").trim() === "1");
  leakCheckRoutes.register(app);
  registerWebLoginRoutes(app, {
    manager: new WebLoginManager({
      browser: createWebLoginBrowser(env),
      engine: createWebLoginEngine(service.adapters.agent2api),
      onComplete: async () => { await service.aggregator.tick(); },
    }),
    publicOrigin: env.CODING_HUB_PUBLIC_ORIGIN,
    authorize(request) {
      const principal = authenticateAdmin(request, service);
      if (!principal) return null;
      const cookie = request.headers.cookie?.split(";").map((part) => part.trim())
        .find((part) => part.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
      const credential = principal.via === "token" ? bearerToken(request) : cookie;
      if (!credential) return null;
      return createHmac("sha256", service.sessionSecret).update(`${principal.via}:${principal.id}:${credential}`).digest("hex");
    },
  });

  const hasUi = existsSync(join(config.uiDist, "index.html"));
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    if (!hasUi || path.startsWith("/api/") || path.startsWith("/gw/")) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    reply.sendFile("index.html");
  });
  if (hasUi) {
    await app.register(fastifyStatic, { root: config.uiDist, prefix: "/" });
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
      // Cancel CLI work before Fastify waits for in-flight requests to drain.
      service.vibeClient?.close();
      service.doubaoCliClient?.close();
      ccode.close();
      phanthyCli.close();
      await acp.close();
      await app.close();
      await service.stop();
    },
  };
}
