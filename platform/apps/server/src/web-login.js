import { randomBytes } from "node:crypto";
import { WEB_LOGIN_KEYS, WEB_LOGIN_VIEWPORT, } from "./web-login-types.js";
export function doubaoCredential(cookies, now) {
    const rows = cookies.filter((cookie) => {
        const domain = cookie.domain.replace(/^\./, "").toLowerCase();
        return (domain === "doubao.com" || domain === "www.doubao.com") && cookie.path === "/"
            && (cookie.expires <= 0 || cookie.expires * 1000 > now);
    }).map((cookie) => ({
        name: cookie.name, value: cookie.value, domain: `.${cookie.domain.replace(/^\./, "").toLowerCase()}`,
        path: "/", expires: cookie.expires > 0 ? cookie.expires : null,
    }));
    if (!rows.some((cookie) => (cookie.name === "sessionid" || cookie.name === "sessionid_ss") && cookie.value))
        return null;
    return JSON.stringify({ cookies: rows });
}
export const WEB_LOGIN_PROVIDERS = [{
        id: "doubaowork", label: "豆包工作",
        navigationHosts: ["doubao.com", "feishu.cn", "larksuite.com"],
        resourceHosts: [
            "doubao.com", "feishu.cn", "larksuite.com", "byteimg.com", "pstatp.com", "bytedance.com",
            "bytedance.net", "bytecdn.cn", "volccdn.com", "volces.com", "snssdk.com", "feishucdn.com",
            "larksuitecdn.com", "larkoffice.com",
        ],
        credential: doubaoCredential,
    }];
export class WebLoginError extends Error {
    statusCode;
    constructor(message, statusCode) {
        super(message);
        this.statusCode = statusCode;
        this.name = "WebLoginError";
    }
}
function active(session) {
    return session.status === "starting" || session.status === "pending" || session.status === "verifying";
}
export function parseWebLoginInput(input) {
    if (!input || typeof input !== "object" || Array.isArray(input))
        throw new WebLoginError("无效的窗口操作", 400);
    const value = input;
    const keys = Object.keys(value).sort().join(",");
    if (["click", "move", "down", "up"].includes(String(value.type)) && keys === "type,x,y") {
        const { x, y } = value;
        if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)
            && x >= 0 && x < WEB_LOGIN_VIEWPORT.width && y >= 0 && y < WEB_LOGIN_VIEWPORT.height) {
            return { type: value.type, x: Math.floor(x), y: Math.floor(y) };
        }
    }
    if (value.type === "scroll" && keys === "deltaX,deltaY,type") {
        const { deltaX, deltaY } = value;
        if (typeof deltaX === "number" && typeof deltaY === "number" && Number.isFinite(deltaX)
            && Number.isFinite(deltaY) && Math.abs(deltaX) <= 4096 && Math.abs(deltaY) <= 4096) {
            return { type: "scroll", deltaX, deltaY };
        }
    }
    if (value.type === "key" && keys === "key,type" && typeof value.key === "string" && WEB_LOGIN_KEYS.has(value.key)) {
        return { type: "key", key: value.key };
    }
    if (value.type === "text" && keys === "text,type" && typeof value.text === "string"
        && value.text.length > 0 && value.text.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(value.text)) {
        return { type: "text", text: value.text };
    }
    throw new WebLoginError("不支持的窗口操作", 400);
}
export class WebLoginManager {
    options;
    sessions = new Map();
    timer;
    now;
    closing = false;
    constructor(options) {
        this.options = options;
        this.now = options.now ?? Date.now;
        this.timer = setInterval(() => { void this.sweep(); }, 15_000);
        this.timer.unref();
    }
    async capabilities() {
        const browser = await this.options.browser.available();
        return {
            ...browser,
            providers: (this.options.providers ?? WEB_LOGIN_PROVIDERS).map(({ id, label }) => ({ id, label })),
            viewport: { ...WEB_LOGIN_VIEWPORT },
            ttlMs: this.options.ttlMs ?? 10 * 60_000,
        };
    }
    async start(providerId, owner) {
        if (this.closing)
            throw new WebLoginError("授权服务正在关闭", 503);
        const provider = (this.options.providers ?? WEB_LOGIN_PROVIDERS).find((item) => item.id === providerId);
        if (!provider)
            throw new WebLoginError("该提供商尚不支持隔离窗口授权", 400);
        await this.sweep();
        const sessions = [...this.sessions.values()];
        if (sessions.some((session) => session.owner === owner && active(session))) {
            throw new WebLoginError("请先完成或取消当前授权窗口", 409);
        }
        if (sessions.filter(active).length >= (this.options.maxActive ?? 3)) {
            throw new WebLoginError("授权窗口已满，请稍后重试", 429);
        }
        if (sessions.some((session) => session.owner === owner && session.retainUntil - 60_000 > this.now() - 3000)) {
            throw new WebLoginError("操作过于频繁，请稍后重试", 429);
        }
        const expiresAt = this.now() + (this.options.ttlMs ?? 10 * 60_000);
        const session = {
            id: randomBytes(24).toString("base64url"), owner, provider, expiresAt, retainUntil: expiresAt + 60_000,
            status: "starting", inputs: Promise.resolve(), queuedInputs: 0,
        };
        this.sessions.set(session.id, session);
        try {
            const availability = await this.options.browser.available();
            if (!availability.available)
                throw new WebLoginError(availability.reason ?? "服务端浏览器暂不可用", 503);
            const flow = await this.options.engine.start(provider.id);
            session.engineState = flow.state;
            this.requireActive(session);
            const url = new URL(flow.authUrl);
            if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
                || !provider.navigationHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
                throw new WebLoginError("引擎返回的授权地址不在该提供商官方站点内", 502);
            }
            const browser = await this.options.browser.open({
                url: flow.authUrl, navigationHosts: provider.navigationHosts, resourceHosts: provider.resourceHosts,
            });
            session.browser = browser;
            this.requireActive(session);
            session.status = "pending";
            return this.publicSession(session);
        }
        catch (error) {
            const safe = error instanceof WebLoginError ? error : new WebLoginError("无法打开隔离授权窗口，请检查服务端浏览器和提供商插件", 502);
            if (active(session)) {
                session.status = "error";
                session.error = safe.message;
                session.retainUntil = this.now() + 60_000;
            }
            await this.release(session);
            throw safe;
        }
    }
    async status(id, owner) {
        const session = this.get(id, owner);
        await this.expire(session);
        return this.publicSession(session);
    }
    async screenshot(id, owner) {
        const session = this.get(id, owner);
        await this.expire(session);
        if (!session.browser || !active(session))
            throw new WebLoginError("授权窗口已关闭", 410);
        if (!session.frame) {
            session.frame = session.browser.screenshot().catch(() => {
                throw new WebLoginError("暂时无法读取授权画面，请稍后重试", 409);
            }).finally(() => { session.frame = undefined; });
        }
        return session.frame;
    }
    async input(id, owner, raw) {
        const input = parseWebLoginInput(raw);
        const session = this.get(id, owner);
        await this.expire(session);
        if (session.status !== "pending" || !session.browser)
            throw new WebLoginError("授权窗口当前不可操作", 409);
        if (session.queuedInputs >= 16)
            throw new WebLoginError("窗口操作过快，请稍后重试", 429);
        session.queuedInputs++;
        const operation = session.inputs.then(async () => {
            if (session.status !== "pending" && session.status !== "verifying")
                throw new WebLoginError("授权窗口已关闭", 410);
            try {
                await session.browser.input(input);
            }
            catch {
                throw new WebLoginError("窗口操作未完成，请刷新画面后重试", 409);
            }
        });
        session.inputs = operation.catch(() => undefined);
        try {
            await operation;
        }
        finally {
            session.queuedInputs--;
        }
    }
    async complete(id, owner) {
        const session = this.get(id, owner);
        await this.expire(session);
        if (session.status === "complete")
            return this.publicSession(session);
        if (session.completing)
            return session.completing;
        if (session.status !== "pending" || !session.browser || !session.engineState) {
            throw new WebLoginError("授权窗口已关闭", 410);
        }
        session.status = "verifying";
        session.error = undefined;
        session.completing = this.finish(session).finally(() => { session.completing = undefined; });
        return session.completing;
    }
    async cancel(id, owner) {
        const session = this.get(id, owner);
        if (session.completing)
            await session.completing.catch(() => undefined);
        if (active(session)) {
            session.status = "cancelled";
            session.retainUntil = this.now() + 60_000;
            await this.release(session);
        }
        return this.publicSession(session);
    }
    async sweep() {
        await Promise.all([...this.sessions.values()].map(async (session) => {
            await this.expire(session);
            if (!active(session) && session.retainUntil <= this.now())
                this.sessions.delete(session.id);
        }));
    }
    async close() {
        this.closing = true;
        clearInterval(this.timer);
        await Promise.allSettled([...this.sessions.values()].map(async (session) => {
            if (session.completing)
                await session.completing.catch(() => undefined);
            if (active(session))
                session.status = "cancelled";
            await this.release(session);
        }));
        await this.options.browser.close();
        this.sessions.clear();
    }
    async finish(session) {
        try {
            await session.inputs;
            const credential = session.provider.credential(await session.browser.cookies(), this.now());
            if (!credential)
                throw new WebLoginError("尚未检测到有效登录，请在窗口内完成登录和验证码后再点击完成授权", 422);
            const result = await this.options.engine.complete(session.engineState, credential);
            if (!result.accountId)
                throw new WebLoginError("引擎未确认账号入池，请稍后重试", 502);
            session.accountId = result.accountId;
            session.status = "complete";
            session.retainUntil = this.now() + 60_000;
            await this.release(session);
            try {
                await this.options.onComplete?.();
            }
            catch {
                session.syncPending = true;
            }
            return this.publicSession(session);
        }
        catch (error) {
            session.status = "pending";
            const safe = error instanceof WebLoginError ? error : new WebLoginError("引擎未确认授权结果，请稍后重试", 502);
            session.error = safe.message;
            await this.expire(session);
            throw safe;
        }
    }
    get(id, owner) {
        const session = this.sessions.get(id);
        if (!session || session.owner !== owner)
            throw new WebLoginError("找不到此授权窗口", 404);
        return session;
    }
    requireActive(session) {
        if (this.closing || !active(session) || session.expiresAt <= this.now())
            throw new WebLoginError("授权窗口已过期或关闭", 410);
    }
    async expire(session) {
        if (active(session) && session.status !== "verifying" && session.expiresAt <= this.now()) {
            session.status = "expired";
            session.retainUntil = this.now() + 60_000;
            await this.release(session);
        }
    }
    async release(session) {
        const browser = session.browser;
        const state = session.engineState;
        session.browser = undefined;
        session.engineState = undefined;
        // New resources may arrive after a cancelled, still-starting operation; release those too.
        const releasing = Promise.allSettled([
            browser?.close(), state && session.status !== "complete" ? this.options.engine.cancel(state) : undefined,
        ]).then(() => undefined);
        const previous = session.releasing;
        session.releasing = previous ? Promise.all([previous, releasing]).then(() => undefined) : releasing;
        await session.releasing;
    }
    publicSession(session) {
        let hostname;
        try {
            hostname = session.browser?.hostname();
        }
        catch { /* A closing popup has no current host. */ }
        return {
            id: session.id, providerId: session.provider.id, label: session.provider.label, status: session.status,
            expiresAt: session.expiresAt, viewport: { ...WEB_LOGIN_VIEWPORT },
            ...(hostname ? { hostname } : {}), ...(session.accountId ? { accountId: session.accountId } : {}),
            ...(session.error ? { error: session.error } : {}), ...(session.syncPending ? { syncPending: true } : {}),
        };
    }
}
//# sourceMappingURL=web-login.js.map