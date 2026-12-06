import { createHash } from "node:crypto";
import { QuworkApiError, quworkCode, quworkPhone } from "./quwork-api.js";
function body(request, keys) {
    try {
        const raw = request.rawBody ?? request.body;
        const value = Buffer.isBuffer(raw) ? JSON.parse(raw.toString("utf8")) : raw;
        if (!value || typeof value !== "object" || Array.isArray(value)
            || Object.keys(value).some((key) => !keys.includes(key)))
            throw new Error();
        return value;
    }
    catch {
        throw new QuworkApiError("请求格式错误或含有不支持的字段", 400);
    }
}
function alias(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== "string" || value.trim().length > 80 || /[\r\n\u0000]/.test(value)) {
        throw new QuworkApiError("名称必须为不超过 80 字符的单行文本", 400);
    }
    return value.trim() || undefined;
}
/** 由控制面统一 admin hook 保护。正常发送短信仅由用户明确操作触发，后台任务不发短信。 */
export function registerQuworkRoutes(app, options) {
    const now = options.now ?? Date.now;
    const sends = new Map();
    const hashPhone = (phone) => createHash("sha256").update(phone).digest("hex");
    const failure = (reply, error) => {
        if (error instanceof QuworkApiError)
            return reply.code(error.statusCode).send({ error: error.message });
        return reply.code(502).send({ error: "QuWork 托管操作未完成，请稍后重试" });
    };
    app.get("/api/onboard/quwork/config", async (_request, reply) => {
        try {
            return await options.captcha();
        }
        catch (error) {
            return failure(reply, error);
        }
    });
    app.get("/api/onboard/quwork/managed", async (_request, reply) => {
        try {
            return { accounts: options.manager.list() };
        }
        catch (error) {
            return failure(reply, error);
        }
    });
    app.post("/api/onboard/quwork/sms/send", { bodyLimit: 16 * 1024 }, async (request, reply) => {
        try {
            const input = body(request, ["phone", "aliyunCaptcha"]);
            const phone = quworkPhone(input.phone);
            if (typeof input.aliyunCaptcha !== "string" || !input.aliyunCaptcha.trim() || input.aliyunCaptcha.length > 8192) {
                throw new QuworkApiError("请先完成官方滑块验证", 400);
            }
            const key = hashPhone(phone);
            const at = now();
            if (sends.has(key) && at - sends.get(key).at < 60_000) {
                throw new QuworkApiError("请至少间隔 60 秒后再发送验证码", 429);
            }
            for (const [id, state] of sends)
                if (at - state.at > 10 * 60_000)
                    sends.delete(id);
            if (sends.size >= 100)
                throw new QuworkApiError("登录操作过多，请稍后再试", 429);
            const state = { at, ready: false, attempts: 0 };
            sends.set(key, state);
            await options.api.sendCode(phone, input.aliyunCaptcha);
            state.ready = true;
            return { ok: true, cooldownSeconds: 60 };
        }
        catch (error) {
            return failure(reply, error);
        }
    });
    app.post("/api/onboard/quwork/login", { bodyLimit: 4096 }, async (request, reply) => {
        try {
            const input = body(request, ["phone", "code", "name"]);
            const phone = quworkPhone(input.phone);
            const code = quworkCode(input.code);
            const name = alias(input.name);
            const key = hashPhone(phone);
            const sent = sends.get(key);
            if (!sent?.ready || now() - sent.at > 10 * 60_000) {
                throw new QuworkApiError("请先完成滑块并发送短信验证码", 400);
            }
            if (++sent.attempts > 5)
                throw new QuworkApiError("验证次数过多，请稍后重新获取验证码", 429);
            const session = await options.api.login(phone, code);
            // 一次性验证码不持久化、不回显；登录成功后仅保留加密会话。
            sends.delete(key);
            const account = await options.manager.enroll(session, name);
            return { ok: true, account };
        }
        catch (error) {
            return failure(reply, error);
        }
    });
    app.patch("/api/onboard/quwork/managed/:id", { bodyLimit: 1024 }, async (request, reply) => {
        try {
            const input = body(request, ["enabled"]);
            const { id } = request.params;
            if (!/^[a-f0-9]{64}$/.test(id) || typeof input.enabled !== "boolean") {
                throw new QuworkApiError("无效的账号标识或启用状态", 400);
            }
            return { ok: true, account: await options.manager.setEnabled(id, input.enabled) };
        }
        catch (error) {
            return failure(reply, error);
        }
    });
}
//# sourceMappingURL=quwork-routes.js.map