/**
 * QuWork 托管账号的被动续期与每日签到管理器。
 *
 * 把「已登录 QuWork 会话」按 user.id 稳定身份落库（加密），
 * 在令牌临近过期（expiresAt - 1h 窗口）时用注入的 refresh 换新，再把新会话定向 sync 进池。
 * 每日签到独立调度：先查官方状态，已领取跳过，按服务端 next_refresh_at 安排下一次检查。
 * 整个列表用一把 SecretBox 信封存进单个 kv key，绝不放进 voice_keys（会混进语音池）。
 *
 * 官方协议（已核实）：refresh 为 GET .../api/user/refresh（Bearer accessToken），
 * 响应只回 token / expire(s)，没有 llm_token —— 客户端会保留旧 llmToken。
 * 因此刷新后必须沿用旧 llmToken，绝不用 refresh 结果覆盖它。
 *
 * 安全契约（与 quwork-onboard.ts 一致）：
 * - 公开记录只出白名单字段，绝不含 phone / token / session / envelope。
 * - 错误与日志只给通用文案，绝不含上游原文、验证码、密码。
 * - 遇需验证码 / 401 / 403 一律置 needs_login 并停止刷新，绝不自动发短信。
 * - 先持久化新 session 再 sync 池：sync 失败只重试 sync，不因池离线重复轮换令牌。
 */
/** 认证类错误：命中即置 needs_login 并停止刷新（不重试、不发短信）。 */
export class QuworkAuthError extends Error {
    needsLogin = true;
    constructor(message = "QuWork 会话需要重新登录") {
        super(message);
        this.name = "QuworkAuthError";
    }
}
const KV_KEY = "secret:quwork-managed";
/** 定时扫描周期：60s 足够（真正的刷新节奏由 nextAttemptAt 决定）。 */
const TIMER_INTERVAL_MS = 60 * 1000;
/** 刷新窗口：到期前 1 小时换新。 */
const REFRESH_WINDOW_MS = 60 * 60 * 1000;
/** 缺 expiry 时的兜底刷新间隔（按 2h TTL - 1h 窗口 = 1h）。 */
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
/** 最小尝试间隔：防止 expire 过近造成刷新死循环。 */
const MIN_INTERVAL_MS = 60 * 1000;
/** 普通网络错误的首次退避。 */
const BACKOFF_BASE_MS = 60 * 1000;
/** 退避上限。 */
const BACKOFF_MAX_MS = 60 * 60 * 1000;
// ── helpers ─────────────────────────────────────────────────────────────
/** 用 SHA256(字符串化 userId) 作稳定身份键：不泄露真实 id，新号旧号也不冲突。 */
async function identityHash(userId) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`quwork-user:${String(userId)}`));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** 通用判定：是不是认证失败（需要重新登录）。 */
function isAuthError(error) {
    if (error instanceof QuworkAuthError)
        return true;
    if (!error || typeof error !== "object")
        return false;
    const candidate = error;
    if (candidate.needsLogin === true)
        return true;
    return candidate.statusCode === 401 || candidate.statusCode === 403 || candidate.status === 401 || candidate.status === 403;
}
/** 解析 expiresAt：支持 ISO 字符串 / 秒 epoch / 毫秒 epoch。无法识别返回 null。 */
function parseExpiry(value) {
    if (value === null || value === undefined || value === "")
        return null;
    if (typeof value === "number") {
        if (!Number.isFinite(value) || value <= 0)
            return null;
        // 秒级 epoch（< 1e12 一定是秒，毫秒级时间戳早已超过 1e12）
        return value < 1e12 ? value * 1000 : value;
    }
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed)
            return null;
        if (/^\d+$/.test(trimmed))
            return parseExpiry(Number(trimmed));
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}
/** 通用化错误文案，绝不夹带上游原文。 */
function describeError(error) {
    if (isAuthError(error))
        return "会话已失效，需要重新登录";
    if (error instanceof Error && error.name === "AbortError")
        return "刷新超时";
    return "续期失败，将稍后重试";
}
function toPublic(record) {
    return {
        id: record.id,
        alias: record.alias,
        userId: record.userId,
        hasSession: record.session !== null,
        needsLogin: record.needsLogin,
        accessTokenExpiresAt: record.expiresAt,
        lastRefreshAt: record.lastRefreshAt,
        lastSyncAt: record.lastSyncAt,
        lastError: record.lastError,
        refreshCount: record.refreshCount,
        syncCount: record.syncCount,
        pendingSync: record.pendingSync,
        nextAttemptAt: record.nextAttemptAt,
        enabled: record.enabled,
        dailyCheckin: {
            status: record.dailyCheckin.status,
            lastCheckedAt: record.dailyCheckin.lastCheckedAt,
            lastClaimedAt: record.dailyCheckin.lastClaimedAt,
            nextAttemptAt: record.dailyCheckin.nextAttemptAt,
            points: record.dailyCheckin.points,
            consecutiveDays: record.dailyCheckin.consecutiveDays,
            lastError: record.dailyCheckin.lastError,
        },
    };
}
function blankDailyCheckin() {
    return {
        status: "pending", lastCheckedAt: null, lastClaimedAt: null, nextAttemptAt: null,
        points: null, consecutiveDays: null, lastError: null, failureCount: 0,
    };
}
function validUserId(value) {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value)))
        return null;
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}
function validCredential(value) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= 32_768 && !/[\r\n\u0000]/.test(value);
}
function blankRecord(id, userId, alias, nowMs) {
    return {
        id,
        alias,
        userId,
        session: null,
        needsLogin: false,
        expiresAt: null,
        lastRefreshAt: null,
        lastSyncAt: null,
        lastError: null,
        refreshCount: 0,
        syncCount: 0,
        pendingSync: false,
        nextAttemptAt: nowMs,
        enabled: true,
        identityMismatch: false,
        failureCount: 0,
        dailyCheckin: blankDailyCheckin(),
    };
}
// ── manager ─────────────────────────────────────────────────────────────
export class QuworkManagedManager {
    options;
    now;
    log;
    timer = null;
    stopped = false;
    scanning = false;
    /** 串行队列：全部写操作经过同一条链，防 lost update 与 provider 并发。 */
    queue = Promise.resolve();
    inflight = 0;
    constructor(options) {
        this.options = options;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? (() => { });
    }
    // ── persistence ──────────────────────────────────────────────────────
    load() {
        const envelope = this.options.store.kvGet(KV_KEY);
        if (!envelope)
            return [];
        try {
            const plain = this.options.secrets.decrypt(envelope);
            const parsed = JSON.parse(plain);
            if (!Array.isArray(parsed) || parsed.some((item) => !item || typeof item !== "object"
                || typeof item.id !== "string" || !/^[a-f0-9]{64}$/.test(item.id)
                || validUserId(item.userId) === null || typeof item.alias !== "string"
                || (item.session !== null && (!item.session || validUserId(item.session.user?.id) !== String(item.userId)
                    || !validCredential(item.session.accessToken) || !validCredential(item.session.llmToken)))))
                throw new Error();
            return parsed.map((record) => ({
                ...record,
                enabled: record.enabled !== false,
                dailyCheckin: { ...blankDailyCheckin(), ...record.dailyCheckin },
            }));
        }
        catch {
            // 不把损坏记录当空列表，否则下一次登记会覆盖仍可恢复的旧会话。
            this.log("托管记录无法读取，已停止写入以保护原数据");
            throw new Error("QuWork 托管记录无法读取，请检查加密密钥与数据备份");
        }
    }
    save(records) {
        this.options.store.kvSet(KV_KEY, this.options.secrets.encrypt(JSON.stringify(records)));
    }
    // ── serialization ────────────────────────────────────────────────────
    serialize(task) {
        if (this.stopped)
            return Promise.reject(new Error("QuWork 托管服务已停止"));
        const run = this.queue.then(task, task);
        this.queue = run.catch(() => { });
        return run;
    }
    // ── public API ───────────────────────────────────────────────────────
    /** 仅白名单公开字段，绝不含 phone / token / session / envelope。 */
    list() {
        return this.load().map(toPublic);
    }
    /**
     * 落库一个会话（新号追加、旧号按 userId 覆盖），随后定向 sync 进池。
     * 注意：这里登记的是客户端给的完整会话（含 llmToken），不经 refresh。
     */
    async enroll(session, name) {
        const nowMs = this.now();
        const userId = validUserId(session?.user?.id);
        if (userId === null || !validCredential(session?.accessToken) || !validCredential(session?.llmToken)) {
            throw new QuworkAuthError("会话缺少有效身份或凭证");
        }
        // 最小化存储，丢弃调用方附加的手机号、验证码及用户资料。
        const clean = {
            accessToken: session.accessToken, llmToken: session.llmToken,
            expiresAt: session.expiresAt, user: { id: userId },
        };
        return this.serialize(async () => {
            const records = this.load();
            const id = await identityHash(userId);
            const expiresAt = parseExpiry(clean.expiresAt);
            const existing = records.find((record) => record.id === id);
            const alias = typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : existing?.alias ?? "QuWork 账号";
            let record;
            if (existing) {
                // 旧号：稳定身份不变，只更新会话与别名，清掉上次的登录/错误状态。
                record = {
                    ...existing,
                    alias,
                    session: clean,
                    needsLogin: false,
                    identityMismatch: false,
                    lastError: null,
                    expiresAt,
                    lastRefreshAt: nowMs,
                    failureCount: 0,
                    pendingSync: true,
                    nextAttemptAt: nowMs,
                    dailyCheckin: { ...existing.dailyCheckin, nextAttemptAt: nowMs, failureCount: 0 },
                };
            }
            else {
                record = blankRecord(id, userId, alias, nowMs);
                record.session = clean;
                record.expiresAt = expiresAt;
                record.lastRefreshAt = nowMs;
                record.pendingSync = true;
            }
            // 先持久化新 session，再 sync 池（关键顺序，见模块头注释）。
            const nextRecords = existing ? records.map((item) => (item.id === id ? record : item)) : [...records, record];
            this.save(nextRecords);
            const synced = await this.syncRecord(record, nextRecords);
            // sync 结果（成功或失败）也要落盘，否则 enroll 的同步状态不会持久化。
            this.save(synced.all);
            return toPublic(synced.record);
        });
    }
    /**
     * 扫描并处理到期账号：refresh 换新 → 持久化 → 定向 sync。
     * 可在测试里直接调用。stop 之后为 no-op。
     */
    async syncDue() {
        if (this.stopped)
            return;
        return this.serialize(async () => {
            if (this.stopped)
                return;
            const nowMs = this.now();
            const records = this.load();
            let nextRecords = records;
            for (const record of records) {
                if (!record.session)
                    continue;
                if (record.identityMismatch || record.needsLogin)
                    continue; // 认证失败或身份换人后只能人工重新登录
                if (this.stopped)
                    break;
                if (!record.enabled)
                    continue; // 已暂停：续期、同步和签到全部停止。
                if (this.isDue(record, nowMs)) {
                    // pendingSync 只重试同步，不再 refresh：避免因池离线重复轮换令牌。
                    nextRecords = record.pendingSync
                        ? (await this.syncRecord(record, nextRecords)).all
                        : await this.refreshRecord(record, nextRecords, nowMs);
                }
                // 使用续期后的会话；签到有独立时钟，不受账号池同步退避影响。
                const current = nextRecords.find((item) => item.id === record.id);
                if (!this.stopped && !current.needsLogin && !current.identityMismatch && this.options.dailyCheckin
                    && (current.dailyCheckin.nextAttemptAt ?? nowMs) <= nowMs
                    && (current.expiresAt === null || current.expiresAt > this.now())) {
                    nextRecords = await this.checkinRecord(current, nextRecords);
                    // 每个账号立即落库，后续账号失败或重启不会丢掉此前的签到状态。
                    this.save(nextRecords);
                }
            }
            // 只有确实发生变化才写盘，避免无谓的加密写。
            if (nextRecords !== records)
                this.save(nextRecords);
        });
    }
    /**
     * 暂停 / 恢复某账号的托管。
     * enabled=false：syncDue 跳过该账号（不续期、不同步、不签到）。
     * enabled=true：恢复参与；若账号处于 needs_login，本方法不会清掉该状态——
     * 需重新 enroll 提供新会话后才会回到正常续期（绝不自动改写登录态）。
     */
    async setEnabled(id, enabled) {
        return this.serialize(async () => {
            const records = this.load();
            const existing = records.find((record) => record.id === id);
            if (!existing)
                throw new Error("账号不存在");
            const updated = { ...existing, enabled };
            const nextRecords = this.replace(records, updated);
            this.save(nextRecords);
            return toPublic(updated);
        });
    }
    /** 启动定时扫描（unref，不阻塞进程退出）。 */
    start() {
        if (this.timer)
            return;
        this.stopped = false;
        this.timer = setInterval(() => {
            if (this.stopped || this.scanning)
                return;
            this.scanning = true;
            void this.syncDue().catch(() => this.log("QuWork 托管扫描失败，请检查数据与加密配置"))
                .finally(() => { this.scanning = false; });
        }, TIMER_INTERVAL_MS);
        this.timer.unref();
    }
    /** 停止定时器，并等待在途操作结束后才返回（之后不再写已关闭的 DB）。 */
    async stop() {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        // 排干队列尾，确保在途写已完成，不会再触碰已关闭的 DB。
        await this.queue;
    }
    // ── internals ────────────────────────────────────────────────────────
    async checkinRecord(record, all) {
        const nowMs = this.now();
        const previous = record.dailyCheckin;
        // 先保存最小退避。进程在官方领取后退出时，重启会先查状态，不盲目重复 POST。
        const attempting = {
            ...record,
            dailyCheckin: { ...previous, lastCheckedAt: nowMs, nextAttemptAt: nowMs + MIN_INTERVAL_MS },
        };
        const persisted = this.replace(all, attempting);
        this.save(persisted);
        try {
            this.inflight += 1;
            const result = await this.options.dailyCheckin(record.session, new AbortController().signal);
            const checkedAt = this.now();
            const nextRefreshAt = result.nextRefreshAt !== null && Number.isFinite(result.nextRefreshAt)
                && result.nextRefreshAt > checkedAt ? result.nextRefreshAt : checkedAt + DEFAULT_INTERVAL_MS;
            const updated = {
                ...attempting,
                dailyCheckin: {
                    status: result.status,
                    lastCheckedAt: checkedAt,
                    lastClaimedAt: result.status === "claimed" ? checkedAt : previous.lastClaimedAt,
                    // 人工门槛只定期 GET 检查，绝不尝试绕过；绑定后最多一小时生效。
                    nextAttemptAt: result.status === "wechat_required"
                        ? checkedAt + DEFAULT_INTERVAL_MS
                        : Math.max(checkedAt + MIN_INTERVAL_MS, Math.min(nextRefreshAt, checkedAt + 24 * DEFAULT_INTERVAL_MS)),
                    points: result.points,
                    consecutiveDays: result.consecutiveDays,
                    lastError: result.status === "wechat_required" ? "请先在 QuWork 官方客户端绑定微信"
                        : result.status === "unavailable" ? "官方暂未开放领取，将在下个周期检查" : null,
                    failureCount: 0,
                },
            };
            return this.replace(persisted, updated);
        }
        catch (error) {
            const failures = previous.failureCount + 1;
            const backoff = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16), BACKOFF_MAX_MS);
            const auth = isAuthError(error);
            const updated = {
                ...attempting,
                dailyCheckin: {
                    ...attempting.dailyCheckin,
                    status: "error", failureCount: failures,
                    lastError: auth ? "签到授权已失效，请重新登录" : "签到检查失败，将稍后重试",
                    nextAttemptAt: auth ? null : this.now() + backoff,
                },
            };
            const failed = this.replace(persisted, updated);
            return auth ? this.markNeedsLogin(updated, failed, this.now(), "签到授权已失效，请重新登录") : failed;
        }
        finally {
            this.inflight -= 1;
        }
    }
    /** 是否到期：由 nextAttemptAt 统一调度（refresh 节奏 / sync 重试退避都写在这里）。 */
    isDue(record, nowMs) {
        return (record.nextAttemptAt ?? nowMs) <= nowMs;
    }
    /**
     * 对单个账号 refresh → 持久化 → sync。返回更新后的完整列表。
     * 失败路径保留旧 session（绝不清空登录态）；换人路径同样保留旧 session。
     */
    async refreshRecord(record, all, nowMs) {
        const controller = new AbortController();
        let fresh;
        try {
            this.inflight += 1;
            fresh = await this.options.refresh(record.session, controller.signal);
        }
        catch (error) {
            return this.handleRefreshFailure(record, all, error, nowMs);
        }
        finally {
            this.inflight -= 1;
        }
        const userId = validUserId(fresh?.user?.id);
        if (userId === null || !validCredential(fresh?.accessToken)) {
            return this.markNeedsLogin(record, all, nowMs, "续期返回缺少有效身份或凭证");
        }
        // 刷新成功：身份必须与旧号一致，否则视为令牌换人，保留旧 session。
        const freshIdentity = await identityHash(userId);
        if (freshIdentity !== record.id) {
            const updated = {
                ...record,
                identityMismatch: true,
                needsLogin: true,
                lastError: "续期返回的账号身份不一致，请重新登录",
                nextAttemptAt: nowMs + DEFAULT_INTERVAL_MS,
            };
            return this.replace(all, updated);
        }
        // 官方 refresh 不回 llm_token：沿用旧 llmToken，绝不让 refresh 结果覆盖它。
        const merged = {
            accessToken: fresh.accessToken,
            expiresAt: fresh.expiresAt,
            user: { id: userId },
            llmToken: record.session.llmToken,
        };
        const expiresAt = parseExpiry(merged.expiresAt);
        const updated = {
            ...record,
            session: merged,
            expiresAt,
            lastRefreshAt: nowMs,
            lastError: null,
            needsLogin: false,
            identityMismatch: false,
            refreshCount: record.refreshCount + 1,
            failureCount: 0,
            pendingSync: true,
            nextAttemptAt: nowMs,
        };
        const withFresh = this.replace(all, updated);
        this.save(withFresh);
        const synced = await this.syncRecord(updated, withFresh);
        return synced.all;
    }
    handleRefreshFailure(record, all, error, nowMs) {
        if (isAuthError(error)) {
            return this.markNeedsLogin(record, all, nowMs, describeError(error));
        }
        const failures = (record.failureCount ?? 0) + 1;
        const backoff = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16), BACKOFF_MAX_MS);
        const updated = {
            ...record,
            failureCount: failures,
            lastError: describeError(error),
            nextAttemptAt: nowMs + backoff,
        };
        this.log(`QuWork 托管续期失败，将在 ${Math.round(backoff / 1000)}s 后重试`);
        return this.replace(all, updated);
    }
    markNeedsLogin(record, all, nowMs, message) {
        const updated = {
            ...record,
            needsLogin: true,
            lastError: message,
            // 认证失败停止重试：等重新 enroll 提供新会话，不自动发短信。
            nextAttemptAt: null,
        };
        this.log(`QuWork 托管账号需要重新登录：${message}`);
        return this.replace(all, updated);
    }
    /**
     * 定向把一个账号的 session sync 进池。失败只留 pendingSync，
     * 下次 tick 只重试 sync，不再 refresh（不重复轮换令牌）。
     */
    async syncRecord(record, all) {
        if (!record.session)
            return { record, all };
        const nowMs = this.now();
        let result;
        try {
            this.inflight += 1;
            result = await this.options.sync(record.session, record.alias);
        }
        catch (error) {
            if (isAuthError(error)) {
                const marked = this.markNeedsLogin(record, all, nowMs, describeError(error));
                const updated = marked.find((item) => item.id === record.id);
                return { record: updated, all: marked };
            }
            const failures = (record.failureCount ?? 0) + 1;
            const backoff = Math.min(BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 16), BACKOFF_MAX_MS);
            const updated = {
                ...record,
                failureCount: failures,
                pendingSync: true,
                lastError: "同步到账号池失败，将仅重试同步",
                nextAttemptAt: nowMs + backoff,
            };
            this.log("QuWork 托管同步失败，将仅重试同步");
            return { record: updated, all: this.replace(all, updated) };
        }
        finally {
            this.inflight -= 1;
        }
        const syncedAt = this.now();
        const updated = {
            ...record,
            syncCount: record.syncCount + 1,
            lastSyncAt: syncedAt,
            pendingSync: false,
            lastError: null,
            failureCount: 0,
            nextAttemptAt: this.nextRefreshAt(record.expiresAt, syncedAt),
        };
        return { record: updated, all: this.replace(all, updated) };
    }
    /**
     * 下一次 refresh 时间：到期前 1h（expiresAt - 1h）；缺 expiry 走默认 1h 兜底。
     * 无论如何至少间隔 MIN_INTERVAL_MS，防止 expire 过近造成刷新死循环。
     */
    nextRefreshAt(expiresAt, fromMs) {
        const target = expiresAt === null ? fromMs + DEFAULT_INTERVAL_MS : expiresAt - REFRESH_WINDOW_MS;
        return Math.max(target, fromMs + MIN_INTERVAL_MS);
    }
    replace(all, updated) {
        return all.map((item) => (item.id === updated.id ? updated : item));
    }
}
//# sourceMappingURL=quwork-managed.js.map