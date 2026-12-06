import { WebLoginError } from "./web-login.js";
function dataOf(input) {
    if (!input || typeof input !== "object" || Array.isArray(input))
        return {};
    const record = input;
    if (record.success === false)
        throw new WebLoginError("引擎未接受授权请求", 502);
    return record.data && typeof record.data === "object" && !Array.isArray(record.data)
        ? record.data : record;
}
function accountIdOf(input) {
    const data = dataOf(input);
    const session = data.session && typeof data.session === "object" && !Array.isArray(data.session)
        ? data.session : {};
    const id = data.accountId || session.accountUid || session.id;
    return typeof id === "string" && id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id) ? id : undefined;
}
export function createWebLoginEngine(adapter, options = {}) {
    const submitted = new Set();
    const sleep = options.sleep ?? ((ms) => new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
    }));
    const poll = async (state, count) => {
        for (let index = 0; index < count; index++) {
            let data;
            try {
                data = dataOf(await adapter.loginStatus(state));
            }
            catch {
                throw new WebLoginError("无法确认引擎授权状态，请稍后重试", 502);
            }
            const accountId = accountIdOf(data);
            if (accountId) {
                submitted.delete(state);
                return { accountId };
            }
            if (data.error || (data.done === true && data.pending !== true)) {
                submitted.delete(state);
                throw new WebLoginError("引擎未完成授权，请检查登录是否成功，必要时重新发起", 422);
            }
            if (index + 1 < count)
                await sleep(500);
        }
        return null;
    };
    return {
        async start(provider) {
            let data;
            try {
                data = dataOf(await adapter.startLogin(provider));
            }
            catch {
                throw new WebLoginError("无法发起该提供商授权，请检查插件是否已安装并启用", 502);
            }
            const state = data.state ?? data.flow;
            const authUrl = data.authUrl ?? data.url;
            if (typeof state !== "string" || !state || state.length > 1024 || typeof authUrl !== "string" || !authUrl) {
                if (typeof state === "string" && state)
                    await adapter.cancelLogin(state).catch(() => undefined);
                throw new WebLoginError("引擎未返回完整授权会话，请检查提供商插件", 502);
            }
            return { state, authUrl };
        },
        async complete(state, credential) {
            const existing = await poll(state, 1);
            if (existing)
                return existing;
            if (!submitted.has(state)) {
                submitted.add(state);
                let callback;
                try {
                    callback = dataOf(await adapter.completeLogin(state, credential));
                }
                catch {
                    // A response can be lost after insertion. Check the same flow, never infer success from other accounts.
                    const recovered = await poll(state, 1);
                    if (recovered)
                        return recovered;
                    submitted.delete(state);
                    throw new WebLoginError("引擎未确认授权结果，请稍后重试", 502);
                }
                const accountId = accountIdOf(callback);
                if (accountId) {
                    submitted.delete(state);
                    return { accountId };
                }
            }
            const result = await poll(state, options.maxPolls ?? 12);
            if (result)
                return result;
            throw new WebLoginError("授权已提交，但尚未确认账号入池，请稍后再次点击完成授权", 409);
        },
        async cancel(state) {
            submitted.delete(state);
            await adapter.cancelLogin(state);
        },
    };
}
//# sourceMappingURL=web-login-engine.js.map