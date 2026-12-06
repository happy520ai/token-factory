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
/** 一次 QuWork 会话快照。user.id 是稳定身份的唯一定义。 */
export interface QuworkSession {
    accessToken: string;
    llmToken: string;
    expiresAt?: number | string | null;
    user: {
        id: number | string;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}
/** 定向同步进账号池的结果（providerId/accountId 必填，其余透传）。 */
export interface QuworkSyncResult {
    providerId: string;
    accountId: string;
    [key: string]: unknown;
}
/** 官方状态决定是否领取以及何时进入下一个签到周期。nextRefreshAt 为毫秒 epoch。 */
export interface QuworkDailyCheckinResult {
    status: "claimed" | "wechat_required" | "unavailable";
    points: number | null;
    consecutiveDays: number | null;
    nextRefreshAt: number | null;
}
export interface QuworkDailyCheckinState {
    status: "pending" | QuworkDailyCheckinResult["status"] | "error";
    lastCheckedAt: number | null;
    lastClaimedAt: number | null;
    nextAttemptAt: number | null;
    points: number | null;
    consecutiveDays: number | null;
    lastError: string | null;
}
/** 对外公开的账号记录：仅白名单字段，无任何敏感值。 */
export interface QuworkPublicRecord {
    id: string;
    alias: string;
    userId: string;
    hasSession: boolean;
    needsLogin: boolean;
    /** 是否参与自动续期；false 表示被暂停。 */
    enabled: boolean;
    /** accessToken 的过期时间（毫秒 epoch）；null 表示上游未给。 */
    accessTokenExpiresAt: number | null;
    lastRefreshAt: number | null;
    lastSyncAt: number | null;
    lastError: string | null;
    refreshCount: number;
    syncCount: number;
    /** sync 尚未成功，下次只重试 sync（不重复 refresh）。 */
    pendingSync: boolean;
    /** 下次允许尝试的时间（含 backoff）。 */
    nextAttemptAt: number | null;
    dailyCheckin: QuworkDailyCheckinState;
}
/** store / secrets 的最小结构依赖，便于测试注入替身。 */
export interface QuworkManagedStore {
    kvGet(key: string): string | null;
    kvSet(key: string, value: string): void;
}
export interface QuworkManagedSecrets {
    encrypt(plain: string): string;
    decrypt(envelope: string): string;
}
export interface QuworkManagedOptions {
    store: QuworkManagedStore;
    secrets: QuworkManagedSecrets;
    /** 用旧会话换新。返回的 session 只会带新的 accessToken/expire，llmToken 由本层沿用旧值。 */
    refresh: (session: QuworkSession, signal: AbortSignal) => Promise<QuworkSession>;
    sync: (session: QuworkSession, name: string) => Promise<QuworkSyncResult>;
    dailyCheckin?: (session: QuworkSession, signal: AbortSignal) => Promise<QuworkDailyCheckinResult>;
    now?: () => number;
    log?: (message: string) => void;
}
/** 认证类错误：命中即置 needs_login 并停止刷新（不重试、不发短信）。 */
export declare class QuworkAuthError extends Error {
    readonly needsLogin = true;
    constructor(message?: string);
}
export declare class QuworkManagedManager {
    private readonly options;
    private readonly now;
    private readonly log;
    private timer;
    private stopped;
    private scanning;
    /** 串行队列：全部写操作经过同一条链，防 lost update 与 provider 并发。 */
    private queue;
    private inflight;
    constructor(options: QuworkManagedOptions);
    private load;
    private save;
    private serialize;
    /** 仅白名单公开字段，绝不含 phone / token / session / envelope。 */
    list(): QuworkPublicRecord[];
    /**
     * 落库一个会话（新号追加、旧号按 userId 覆盖），随后定向 sync 进池。
     * 注意：这里登记的是客户端给的完整会话（含 llmToken），不经 refresh。
     */
    enroll(session: QuworkSession, name?: string): Promise<QuworkPublicRecord>;
    /**
     * 扫描并处理到期账号：refresh 换新 → 持久化 → 定向 sync。
     * 可在测试里直接调用。stop 之后为 no-op。
     */
    syncDue(): Promise<void>;
    /**
     * 暂停 / 恢复某账号的托管。
     * enabled=false：syncDue 跳过该账号（不续期、不同步、不签到）。
     * enabled=true：恢复参与；若账号处于 needs_login，本方法不会清掉该状态——
     * 需重新 enroll 提供新会话后才会回到正常续期（绝不自动改写登录态）。
     */
    setEnabled(id: string, enabled: boolean): Promise<QuworkPublicRecord>;
    /** 启动定时扫描（unref，不阻塞进程退出）。 */
    start(): void;
    /** 停止定时器，并等待在途操作结束后才返回（之后不再写已关闭的 DB）。 */
    stop(): Promise<void>;
    private checkinRecord;
    /** 是否到期：由 nextAttemptAt 统一调度（refresh 节奏 / sync 重试退避都写在这里）。 */
    private isDue;
    /**
     * 对单个账号 refresh → 持久化 → sync。返回更新后的完整列表。
     * 失败路径保留旧 session（绝不清空登录态）；换人路径同样保留旧 session。
     */
    private refreshRecord;
    private handleRefreshFailure;
    private markNeedsLogin;
    /**
     * 定向把一个账号的 session sync 进池。失败只留 pendingSync，
     * 下次 tick 只重试 sync，不再 refresh（不重复轮换令牌）。
     */
    private syncRecord;
    /**
     * 下一次 refresh 时间：到期前 1h（expiresAt - 1h）；缺 expiry 走默认 1h 兜底。
     * 无论如何至少间隔 MIN_INTERVAL_MS，防止 expire 过近造成刷新死循环。
     */
    private nextRefreshAt;
    private replace;
}
