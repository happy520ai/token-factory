import { WebLoginError } from "./web-login.js";
function jsonObject(request) {
    let body = request.rawBody ?? request.body;
    if (Buffer.isBuffer(body) || typeof body === "string") {
        try {
            body = body.length ? JSON.parse(body.toString()) : {};
        }
        catch {
            throw new WebLoginError("请求必须是有效的 JSON 对象", 400);
        }
    }
    if (body === undefined)
        return {};
    if (!body || typeof body !== "object" || Array.isArray(body))
        throw new WebLoginError("请求必须是 JSON 对象", 400);
    return body;
}
export function webLoginSameOrigin(request, publicOrigin) {
    if (request.headers["sec-fetch-site"] === "cross-site")
        return false;
    const origin = request.headers.origin;
    if (origin === undefined)
        return true;
    try {
        const parsed = new URL(origin);
        if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password)
            return false;
        return publicOrigin ? parsed.origin === new URL(publicOrigin).origin : parsed.host === request.headers.host;
    }
    catch {
        return false;
    }
}
export function registerWebLoginRoutes(app, options) {
    const owners = new WeakMap();
    app.register(async (scope) => {
        scope.addHook("preHandler", async (request, reply) => {
            reply.headers({
                "cache-control": "no-store, max-age=0", pragma: "no-cache",
                "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
                "cross-origin-resource-policy": "same-origin",
            });
            const owner = options.authorize(request);
            if (!owner)
                return reply.code(401).send({ error: "unauthorized" });
            if (!webLoginSameOrigin(request, options.publicOrigin))
                return reply.code(403).send({ error: "只允许从当前控制台操作授权窗口" });
            owners.set(request, owner);
        });
        scope.setErrorHandler((error, _request, reply) => {
            if (error instanceof WebLoginError)
                return reply.code(error.statusCode).send({ error: error.message });
            const status = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
            return reply.code(typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500 ? status : 500)
                .send({ error: "授权请求未完成，请稍后重试" });
        });
        scope.addHook("onClose", async () => { await options.manager.close(); });
        const target = (request) => {
            const id = request.params.id ?? "";
            if (!/^[A-Za-z0-9_-]{32}$/.test(id))
                throw new WebLoginError("找不到此授权窗口", 404);
            return { id, owner: owners.get(request) };
        };
        const emptyBody = (request) => {
            if (Object.keys(jsonObject(request)).length)
                throw new WebLoginError("此操作不接受凭证或其他参数", 400);
        };
        scope.get("/capabilities", async () => options.manager.capabilities());
        scope.post("/start", { bodyLimit: 1024 }, async (request, reply) => {
            const body = jsonObject(request);
            if (Object.keys(body).join(",") !== "provider" || typeof body.provider !== "string" || body.provider.length > 64) {
                throw new WebLoginError("仅接受 provider 参数", 400);
            }
            const session = await options.manager.start(body.provider, owners.get(request));
            if (request.raw.aborted || reply.raw.destroyed) {
                await options.manager.cancel(session.id, owners.get(request));
                return;
            }
            return reply.code(201).send(session);
        });
        scope.get("/:id", async (request) => {
            const { id, owner } = target(request);
            return options.manager.status(id, owner);
        });
        scope.get("/:id/frame", async (request, reply) => {
            const { id, owner } = target(request);
            return reply.type("image/jpeg").send(await options.manager.screenshot(id, owner));
        });
        scope.post("/:id/input", { bodyLimit: 12 * 1024 }, async (request) => {
            const { id, owner } = target(request);
            await options.manager.input(id, owner, jsonObject(request));
            return { ok: true };
        });
        scope.post("/:id/complete", { bodyLimit: 1024 }, async (request) => {
            const { id, owner } = target(request);
            emptyBody(request);
            return options.manager.complete(id, owner);
        });
        scope.post("/:id/cancel", { bodyLimit: 1024 }, async (request) => {
            const { id, owner } = target(request);
            emptyBody(request);
            return options.manager.cancel(id, owner);
        });
    }, { prefix: "/api/onboard/browser" });
}
//# sourceMappingURL=web-login-routes.js.map