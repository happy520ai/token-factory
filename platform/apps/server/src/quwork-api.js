const BASE_URL = "https://llm.rrzu.com";
const TIMEOUT_MS = 20_000;
export class QuworkApiError extends Error {
    statusCode;
    needsLogin;
    wechatRequired;
    constructor(message, statusCode = 502, needsLogin = false, wechatRequired = false) {
        super(message);
        this.statusCode = statusCode;
        this.needsLogin = needsLogin;
        this.wechatRequired = wechatRequired;
        this.name = "QuworkApiError";
    }
}
export function quworkPhone(value) {
    if (typeof value !== "string" || !/^1[3-9]\d{9}$/.test(value.trim())) {
        throw new QuworkApiError("请输入有效的 11 位手机号", 400);
    }
    return value.trim();
}
export function quworkCode(value) {
    if (typeof value !== "string" || !/^\d{4,6}$/.test(value.trim())) {
        throw new QuworkApiError("请输入 4–6 位短信验证码", 400);
    }
    return value.trim();
}
function object(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : null;
}
function credential(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 32_768 && !/[\r\n\u0000]/.test(value);
}
function userId(value) {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value)))
        return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}
function epochMs(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
        return null;
    const milliseconds = value < 1e12 ? value * 1000 : value;
    return milliseconds <= 8.64e15 ? milliseconds : null;
}
function expiresAt(value, now) {
    return epochMs(value) ?? now + 2 * 60 * 60_000;
}
/** 官方桌面客户端 auth-api-client 的正常协议；不解滑块、不代收短信、不修改客户端库。 */
export class QuworkApi {
    options;
    fetcher;
    now;
    constructor(options) {
        this.options = options;
        this.fetcher = options.fetcher ?? fetch;
        this.now = options.now ?? Date.now;
    }
    async request(path, init = {}) {
        try {
            const headers = new Headers({ accept: "application/json", "X-QurWork-Env": "prod" });
            if (this.options.version)
                headers.set("X-QurWork-Version", await this.options.version());
            if (!init.method || init.method === "GET") {
                headers.set("cache-control", "no-cache");
                headers.set("pragma", "no-cache");
            }
            new Headers(init.headers).forEach((value, key) => headers.set(key, value));
            const response = await this.fetcher(`${BASE_URL}${path}`, {
                ...init,
                headers,
                redirect: "error",
                signal: init.signal
                    ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)])
                    : AbortSignal.timeout(TIMEOUT_MS),
            });
            if (!response.ok) {
                const denied = response.status === 401 || response.status === 403;
                throw new QuworkApiError(denied ? "QuWork 登录授权已失效，请重新验证" : response.status === 429
                    ? "QuWork 请求过于频繁，请稍后再试" : "QuWork 请求失败，请稍后再试", response.status === 429 ? 429 : denied ? 401 : 502, denied);
            }
            const body = object(await response.json());
            const success = body?.success === true || (typeof body?.success === "number" && body.success !== 0)
                || (typeof body?.success === "string" && ["true", "1"].includes(body.success.trim().toLowerCase()));
            if (!body || !success) {
                const denied = body?.code === 401 || body?.code === 403 || body?.code === "401" || body?.code === "403";
                const wechatRequired = object(body?.data)?.error_code === "wechat_bind_required";
                throw new QuworkApiError(denied ? "QuWork 登录授权已失效，请重新验证" : wechatRequired
                    ? "请先在 QuWork 官方客户端绑定微信" : "QuWork 未接受本次请求，请检查验证状态后重试", denied ? 401 : 400, denied, wechatRequired);
            }
            return body.data;
        }
        catch (error) {
            if (error instanceof QuworkApiError)
                throw error;
            throw new QuworkApiError("无法连接 QuWork，请稍后重试");
        }
    }
    async sendCode(phoneInput, proof) {
        const phone = quworkPhone(phoneInput);
        if (typeof proof !== "string" || !proof.trim() || proof.length > 8192) {
            throw new QuworkApiError("请先完成官方滑块验证", 400);
        }
        const query = new URLSearchParams({ aliyun_captcha: proof });
        await this.request(`/api/sendVerifyCode?${query}`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ phone, type: "login" }).toString(),
        });
    }
    async login(phoneInput, codeInput) {
        const phone = quworkPhone(phoneInput);
        const code = quworkCode(codeInput);
        const device = await this.options.device();
        if (!device.identifier?.trim()) {
            throw new QuworkApiError("无法读取本机设备标识，请保留 QuWork 客户端安装后重试", 503);
        }
        const data = object(await this.request("/api/user/client/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                phone,
                verification_code: code,
                platform: "qurvis",
                device_identifier: device.identifier,
                device_uuid: device.uuid,
                ...(device.channelId ? { channelId: device.channelId } : {}),
            }),
        }));
        if (!data || !credential(data.token))
            throw new QuworkApiError("QuWork 登录响应格式异常");
        if (!credential(data.llm_token)) {
            throw new QuworkApiError("此账号未返回模型凭证，请先在 QuWork 官方客户端确认账号可用", 409);
        }
        let id = userId(object(data.user)?.id);
        if (id === null) {
            const self = object(await this.request("/api/user/self", {
                headers: { authorization: `Bearer ${data.token}` },
            }));
            id = userId(self?.id);
        }
        if (id === null)
            throw new QuworkApiError("QuWork 未返回有效账号身份，未写入账号池");
        return {
            accessToken: data.token,
            llmToken: data.llm_token,
            user: { id },
            expiresAt: expiresAt(data.expire, this.now()),
        };
    }
    /** 先查官方状态，仅 can_claim 时领取；响应不确定则交给下次 GET 核实，绝不盲重试 POST。 */
    async dailyCheckin(session, signal) {
        if (!credential(session.accessToken))
            throw new QuworkApiError("请重新验证 QuWork 登录", 401, true);
        const headers = { authorization: `Bearer ${session.accessToken}` };
        const nonnegative = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
        const status = async () => {
            const data = object(await this.request("/api/user/daily-reward/status", { headers, signal }));
            if (!data || typeof data.can_claim !== "boolean" || typeof data.claimed !== "boolean"
                || !nonnegative(data.points) || !nonnegative(data.consecutive_days) || !nonnegative(data.next_refresh_at)) {
                throw new QuworkApiError("QuWork 签到状态格式异常");
            }
            const required = data.wechat_required === true || data.wechat_required === 1 || data.wechat_required === "1"
                || data.wechat_required === "true";
            return {
                canClaim: data.can_claim, claimed: data.claimed, required,
                points: data.points, consecutiveDays: data.consecutive_days,
                nextRefreshAt: epochMs(data.next_refresh_at),
            };
        };
        let current;
        try {
            current = await status();
            if (!current.claimed && !current.required && current.canClaim) {
                const claimed = object(await this.request("/api/user/daily-reward/claim", { method: "POST", headers, signal }));
                if (!claimed || typeof claimed.granted !== "boolean" || !nonnegative(claimed.points)
                    || !nonnegative(claimed.consecutive_days))
                    throw new QuworkApiError("QuWork 签到领取响应格式异常");
                // 包括 granted=false 的竞态：以官方回读确认今日状态，不能把 HTTP 200 当作领取成功。
                current = await status();
                if (!current.claimed && !current.required && current.canClaim) {
                    throw new QuworkApiError("QuWork 签到结果尚未确认");
                }
            }
            return {
                status: current.claimed ? "claimed" : current.required ? "wechat_required" : "unavailable",
                points: current.points, consecutiveDays: current.consecutiveDays, nextRefreshAt: current.nextRefreshAt,
            };
        }
        catch (error) {
            if (error instanceof QuworkApiError && error.wechatRequired && !error.needsLogin) {
                return {
                    status: "wechat_required", points: current?.points ?? null,
                    consecutiveDays: current?.consecutiveDays ?? null, nextRefreshAt: current?.nextRefreshAt ?? null,
                };
            }
            throw error;
        }
    }
    async refresh(session, signal) {
        if (!credential(session.accessToken))
            throw new QuworkApiError("请重新验证 QuWork 登录", 401, true);
        const data = object(await this.request("/api/user/refresh", {
            headers: { authorization: `Bearer ${session.accessToken}` },
            signal,
        }));
        if (!data || !credential(data.token))
            throw new QuworkApiError("QuWork 续期响应格式异常");
        const self = object(await this.request("/api/user/self", {
            headers: { authorization: `Bearer ${data.token}` },
            signal,
        }));
        const id = userId(self?.id);
        if (id === null)
            throw new QuworkApiError("QuWork 续期身份无法确认，请重新登录", 401, true);
        // 官方 refreshDataSchema 不保证新的 llm_token：保留原模型令牌，不能冒称续期了模型凭证。
        return { ...session, accessToken: data.token, expiresAt: expiresAt(data.expire, this.now()), user: { id } };
    }
}
//# sourceMappingURL=quwork-api.js.map