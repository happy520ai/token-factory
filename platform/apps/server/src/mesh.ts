import type {
  AccountUsageRow,
  Agent2ApiAdapter,
  EngineAccountSummary,
  EngineModel,
  MagpieAdapter,
} from "@coding-hub/engines";

/**
 * 账号调度网（account mesh）。
 *
 * 把两个引擎的账号、额度、真实流量和「模型→账号候选队列」聚合成一张表：
 * - 每个模型能落到几个账号、谁被 block；
 * - 每个账号还剩多少额度、最早哪天到期、多久没被用过、成功率多少；
 * - 根据这些事实给出**半自动**建议动作（启用/禁用/签到/刷新），由管理员
 *   在页面上勾选后一键下发，不自动改账号状态。
 *
 * 与 `RoutingPolicy` 的分工：RoutingPolicy 在引擎侧持续下发「临期优先 +
 * 分摊」的 per-model profile，负责**实际选路**；调度网只负责**把网画出来**
 * 并给出边缘治理建议，不抢路由的活。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** 引擎明确拒绝的候选状态：这些账号不能作为「可用账号」计入。 */
const HARD_BLOCKED = new Set(["limiter", "cooldown", "disabled", "no-credentials"]);

export interface MeshOptions {
  /** 账号流量统计窗口（天）。 */
  usageDays?: number;
  /** 多少天内到期算「临期」。 */
  expiryWarnDays?: number;
  /** 多少天没有请求算「闲置」。 */
  idleDays?: number;
  /** 单次最多评估多少个模型的候选队列（控制引擎压力）。 */
  maxModels?: number;
  /** 快照缓存毫秒。 */
  cacheTtlMs?: number;
  /** 客户端真正在调的模型（优先评估），通常来自网关流量。 */
  trackedModels?: () => string[];
}

export type MeshAccountStatus =
  | "ok"
  | "expiring"
  | "idle"
  | "empty"
  | "disabled"
  | "degraded"
  | "throttled"
  | "unknown";

export interface MeshAccountRow {
  id: string;
  engine: "agent2api" | "magpie";
  provider: string;
  name: string;
  enabled: boolean;
  priority: number | null;
  remaining: number | null;
  soonestExpiry: number | null;
  lastUsedAt: number | null;
  /** 窗口内请求数。 */
  requests: number;
  errors: number;
  /** 401/402/403：凭证/余额/权限——账号坏的信号。 */
  credentialErrors: number;
  /** 429/502/503：容量/限流——上游挤兑，不是账号坏。 */
  capacityErrors: number;
  /** 0..1；窗口内没有请求时为 null。 */
  successRate: number | null;
  /** 该账号出现在多少个模型的候选队列里。 */
  modelCount: number;
  status: MeshAccountStatus;
  flags: string[];
}

export interface MeshModelCell {
  accountId: string;
  name: string;
  provider: string;
  state: string;
  blocked: boolean;
  remaining: number | null;
  expiry: number | null;
}

export interface MeshModelRow {
  model: string;
  available: number;
  blocked: number;
  accounts: MeshModelCell[];
}

export type MeshActionKind = "enable" | "disable" | "priority" | "checkin" | "refresh";

export interface MeshAction {
  /** 稳定 id：`<kind>:<accountId>`。 */
  id: string;
  kind: MeshActionKind;
  accountId: string;
  accountName: string;
  provider: string;
  current: string;
  proposed: string;
  reason: string;
  severity: "info" | "warn" | "critical";
}

export interface MeshSummary {
  accounts: number;
  enabled: number;
  disabled: number;
  expiring: number;
  idle: number;
  empty: number;
  degraded: number;
  models: number;
  actions: number;
}

export interface MeshSnapshot {
  generatedAt: number;
  options: { usageDays: number; expiryWarnDays: number; idleDays: number; maxModels: number };
  summary: MeshSummary;
  accounts: MeshAccountRow[];
  models: MeshModelRow[];
  actions: MeshAction[];
  notes: string[];
}

export interface MeshManufactureProvider {
  id: string;
  label: string;
  accounts: number;
  done: number;
  pending: number;
}

/** 免费 token 制造：签到中心 + 免费额度到账状态。 */
export interface MeshManufacture {
  generatedAt: number;
  autoCheckin: boolean | null;
  running: boolean | null;
  providers: MeshManufactureProvider[];
  todayDone: number;
  todayEligible: number;
  note: string;
  /** 福利池里还有多少家免费 provider 没接入（接入后会自动进调度网）。 */
  unconnectedBenefits?: number | null;
}

export interface MeshApplyResult {
  id: string;
  ok: boolean;
  error?: string;
}

type Log = (level: "info" | "warn", message: string) => void;

interface Credits {
  remaining: number | null;
  soonestExpiry: number | null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function bool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
}

/** 把 `usage/snapshot` 的积分包折算成剩余额度与最早到期时间。 */
export function parseCredits(rows: Array<Record<string, unknown>>): Map<string, Credits> {
  const out = new Map<string, Credits>();
  for (const row of rows) {
    const id = str(row.id);
    if (!id) continue;
    const usage = record(row.usage);
    if (!usage) {
      out.set(id, { remaining: null, soonestExpiry: null });
      continue;
    }
    let remaining: number | null = null;
    let soonestExpiry: number | null = null;
    for (const pack of list(usage.credits)) {
      const remain = num(pack.remain);
      if (remain === null || remain <= 0) continue;
      remaining = (remaining ?? 0) + remain;
      const expiry = num(pack.expireAt);
      if (expiry && expiry > 0 && (soonestExpiry === null || expiry < soonestExpiry)) {
        soonestExpiry = expiry;
      }
    }
    const available = num(usage.available);
    if (remaining === null && available !== null) remaining = available;
    out.set(id, { remaining, soonestExpiry });
  }
  return out;
}

export function decideAccountStatus(input: {
  enabled: boolean;
  remaining: number | null;
  soonestExpiry: number | null;
  lastUsedAt: number | null;
  requests: number;
  errors: number;
  credentialErrors: number;
  capacityErrors: number;
  now: number;
  expiryWarnDays: number;
  idleDays: number;
}): { status: MeshAccountStatus; successRate: number | null; flags: string[] } {
  const successRate = input.requests > 0 ? (input.requests - input.errors) / input.requests : null;
  const credentialRate = input.requests > 0 ? input.credentialErrors / input.requests : 0;
  const capacityRate = input.requests > 0 ? input.capacityErrors / input.requests : 0;
  const flags: string[] = [];
  if (!input.enabled) {
    flags.push("已禁用");
    return { status: "disabled", successRate, flags };
  }
  if (input.remaining !== null && input.remaining <= 0) {
    flags.push("额度耗尽");
    return { status: "empty", successRate, flags };
  }
  // 只有凭证/余额类错误（401/402/403）才算「账号坏了」；429/502/503 是上游
  // 容量挤兑，408 是客户端自己断开——把它们算进来会误杀健康账号。
  if (input.requests >= 3 && credentialRate >= 0.5) {
    flags.push(`凭证类错误 ${Math.round(credentialRate * 100)}%`);
    return { status: "degraded", successRate, flags };
  }
  if (input.requests >= 5 && capacityRate >= 0.5) {
    flags.push(`容量受限 ${Math.round(capacityRate * 100)}%`);
    return { status: "throttled", successRate, flags };
  }
  const warnAt = input.now + input.expiryWarnDays * DAY_MS;
  if (input.soonestExpiry !== null && input.soonestExpiry <= warnAt) {
    flags.push(`${Math.max(0, Math.ceil((input.soonestExpiry - input.now) / DAY_MS))} 天后到期`);
    return { status: "expiring", successRate, flags };
  }
  const idleBefore = input.now - input.idleDays * DAY_MS;
  if (input.requests === 0) {
    if (input.remaining === null) {
      flags.push("无流量·额度未知");
      return { status: "unknown", successRate, flags };
    }
    flags.push(`${input.idleDays} 天无请求`);
    return { status: "idle", successRate, flags };
  }
  if (input.lastUsedAt !== null && input.lastUsedAt < idleBefore) {
    flags.push(`${Math.ceil((input.now - input.lastUsedAt) / DAY_MS)} 天未使用`);
    return { status: "idle", successRate, flags };
  }
  return { status: "ok", successRate, flags };
}

/** 由账号事实推导半自动建议；只产出动作，不执行。 */
export function buildActions(accounts: MeshAccountRow[], now: number): MeshAction[] {
  const out: MeshAction[] = [];
  for (const account of accounts) {
    // Magpie 是 provider 级（key 在引擎内部轮换），没有单账号写入口。
    if (account.engine !== "agent2api") continue;
    const base = {
      accountId: account.id,
      accountName: account.name,
      provider: account.provider,
    };
    if (!account.enabled) {
      const hasBalance = account.remaining === null || account.remaining > 0;
      if (!hasBalance) continue;
      out.push({
        id: `enable:${account.id}`,
        kind: "enable",
        ...base,
        current: "disabled",
        proposed: "enabled",
        reason:
          account.remaining === null
            ? "已禁用，余额未知；确认可用后可启用"
            : `已禁用但仍剩 ${account.remaining} 积分，闲置会过期`,
        severity: account.remaining === null ? "info" : "warn",
      });
      continue;
    }
    if (account.status === "degraded") {
      out.push({
        id: `disable:${account.id}`,
        kind: "disable",
        ...base,
        current: "enabled",
        proposed: "disabled",
        reason: `近 ${account.requests} 次请求里 ${Math.round((account.credentialErrors / Math.max(1, account.requests)) * 100)}% 是凭证类错误（401/402/403），建议禁用并排查`,
        severity: "critical",
      });
      continue;
    }
    if (account.status === "empty") {
      out.push({
        id: `disable:${account.id}`,
        kind: "disable",
        ...base,
        current: "enabled",
        proposed: "disabled",
        reason: "额度已耗尽，建议禁用避免占用模型候选槽位",
        severity: "warn",
      });
      continue;
    }
    if (account.status === "idle") {
      out.push({
        id: `checkin:${account.id}`,
        kind: "checkin",
        ...base,
        current: "idle",
        proposed: "checkin",
        reason:
          `${account.flags[0] ?? "长期未使用"}` +
          (account.remaining !== null ? `，余额 ${account.remaining}` : "") +
          "；建议签到领取免费额度或纳入轮换",
        severity: "info",
      });
      continue;
    }
    // 额度未知只在「完全没流量」时才提示刷新：还在被用的账号说明能用，
    // 每条都弹刷新会把建议清单变成噪音（实测 53/67 条都是它）。
    if (account.remaining === null && account.requests === 0) {
      out.push({
        id: `refresh:${account.id}`,
        kind: "refresh",
        ...base,
        current: "unknown",
        proposed: "refresh",
        reason: "未上报额度且无流量，刷新后调度网才能判断是否闲置/临期",
        severity: "info",
      });
    }
  }
  return out;
}

/** 并发受限地跑任务，避免一次性打爆引擎。 */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      if (item === undefined) break;
      results.push(await task(item));
    }
  });
  await Promise.all(workers);
  return results;
}

export class MeshEngine {
  private cache: { at: number; data: MeshSnapshot } | null = null;
  private mfgCache: { at: number; data: MeshManufacture } | null = null;
  private snapshotInFlight: Promise<MeshSnapshot> | null = null;
  private manufactureInFlight: Promise<MeshManufacture> | null = null;

  constructor(
    private readonly agent2api: Agent2ApiAdapter,
    private readonly magpie: MagpieAdapter,
    private readonly log: Log,
    private readonly options: MeshOptions = {},
  ) {}

  private get usageDays(): number {
    return Math.max(1, this.options.usageDays ?? 30);
  }
  private get expiryWarnDays(): number {
    return Math.max(1, this.options.expiryWarnDays ?? 7);
  }
  private get idleDays(): number {
    return Math.max(1, this.options.idleDays ?? 14);
  }
  private get maxModels(): number {
    return Math.max(1, this.options.maxModels ?? 120);
  }
  private get cacheTtlMs(): number {
    return Math.max(0, this.options.cacheTtlMs ?? 60_000);
  }

  /** 接入/签到/改账号后主动失效缓存，下一次读拿到新事实。 */
  invalidate(): void {
    this.cache = null;
    this.mfgCache = null;
    // 旧查询可以返回给原调用方，但不能回填缓存或被变更后的读取复用。
    this.snapshotInFlight = null;
    this.manufactureInFlight = null;
  }

  /** The last computed snapshot whatever its age; a page answers from it while `snapshot()` refreshes. */
  stale(): MeshSnapshot | null {
    return this.cache?.data ?? null;
  }

  snapshot(force = false): Promise<MeshSnapshot> {
    if (!force && this.cache && Date.now() - this.cache.at < this.cacheTtlMs) {
      return Promise.resolve(this.cache.data);
    }
    if (!force && this.snapshotInFlight) return this.snapshotInFlight;
    const pending: Promise<MeshSnapshot> = this.compute()
      .then((data) => {
        if (this.snapshotInFlight === pending) this.cache = { at: Date.now(), data };
        return data;
      })
      .catch((error: Error) => {
        this.log("warn", `mesh: ${error.message}`);
        return this.emptySnapshot(`调度网计算失败：${error.message}`);
      })
      .finally(() => {
        if (this.snapshotInFlight === pending) this.snapshotInFlight = null;
      });
    this.snapshotInFlight = pending;
    return pending;
  }

  manufacture(force = false): Promise<MeshManufacture> {
    if (!force && this.mfgCache && Date.now() - this.mfgCache.at < this.cacheTtlMs) {
      return Promise.resolve(this.mfgCache.data);
    }
    if (!force && this.manufactureInFlight) return this.manufactureInFlight;
    const pending: Promise<MeshManufacture> = this.computeManufacture()
      .then((data) => {
        if (this.manufactureInFlight === pending) this.mfgCache = { at: Date.now(), data };
        return data;
      })
      .catch((error: Error) => {
        this.log("warn", `mesh manufacture: ${error.message}`);
        return {
          generatedAt: Date.now(),
          autoCheckin: null,
          running: null,
          providers: [],
          todayDone: 0,
          todayEligible: 0,
          note: `签到数据读取失败：${error.message}`,
        };
      })
      .finally(() => {
        if (this.manufactureInFlight === pending) this.manufactureInFlight = null;
      });
    this.manufactureInFlight = pending;
    return pending;
  }

  /** 执行前端勾选的动作；逐条返回成功/失败，不因一条失败中断其余。 */
  async apply(ids: string[]): Promise<{ results: MeshApplyResult[] }> {
    const snapshot = await this.snapshot();
    const actions = new Map(snapshot.actions.map((action) => [action.id, action]));
    const results: MeshApplyResult[] = [];
    for (const id of ids.slice(0, 200)) {
      const action = actions.get(id);
      if (!action) {
        results.push({ id, ok: false, error: "动作已过期或不存在，请刷新调度网" });
        continue;
      }
      try {
        switch (action.kind) {
          case "enable":
            await this.agent2api.updateAccount(action.accountId, { enabled: true });
            break;
          case "disable":
            await this.agent2api.updateAccount(action.accountId, { enabled: false });
            break;
          case "priority": {
            const next = Number(action.proposed);
            await this.agent2api.updateAccount(action.accountId, {
              priority: Number.isFinite(next) ? next : 0,
            });
            break;
          }
          case "checkin":
            await this.agent2api.checkin(action.accountId);
            // 签到到账后立刻刷新额度，调度网的余额/到期才会更新。
            await this.agent2api.refreshUsage(action.accountId).catch(() => undefined);
            break;
          case "refresh":
            await this.agent2api.refreshUsage(action.accountId);
            break;
        }
        results.push({ id, ok: true });
      } catch (error) {
        results.push({ id, ok: false, error: (error as Error).message });
      }
    }
    this.invalidate();
    const ok = results.filter((item) => item.ok).length;
    this.log("info", `mesh: 已应用 ${ok}/${results.length} 个动作`);
    return { results };
  }

  private emptySnapshot(note: string): MeshSnapshot {
    return {
      generatedAt: Date.now(),
      options: {
        usageDays: this.usageDays,
        expiryWarnDays: this.expiryWarnDays,
        idleDays: this.idleDays,
        maxModels: this.maxModels,
      },
      summary: {
        accounts: 0, enabled: 0, disabled: 0, expiring: 0, idle: 0, empty: 0, degraded: 0,
        models: 0, actions: 0,
      },
      accounts: [],
      models: [],
      actions: [],
      notes: [note],
    };
  }

  private async compute(): Promise<MeshSnapshot> {
    const now = Date.now();
    const [rawAccounts, usageRows, stats, catalog, magpieAccounts] = await Promise.all([
      this.agent2api.accountRecords(),
      this.agent2api.usageResults(),
      this.agent2api.accountUsage(this.usageDays),
      this.agent2api.models(),
      this.magpie.accounts().catch((): EngineAccountSummary[] => []),
    ]);

    const credits = parseCredits(usageRows);
    const statsById = new Map<string, AccountUsageRow>(stats.map((row) => [row.id, row]));

    // 模型范围：优先客户端真正在调的模型（网关流量），其余按目录顺序补齐；
    // 引擎目录有上千个模型，全量拉队列既慢又没意义。
    const chatModels = catalog.filter((model) => model.id && !/image/i.test(model.id));
    const tracked = new Set((this.options.trackedModels?.() ?? []).map((id) => id.toLowerCase()));
    const preferred = tracked.size
      ? chatModels.filter((model) => tracked.has(model.id.toLowerCase()))
      : [];
    const rest = chatModels.filter((model) => !tracked.has(model.id.toLowerCase()));
    const scope = [...preferred, ...rest].slice(0, this.maxModels);

    const queues = new Map<string, { ordered: Array<Record<string, unknown>>; blocked: Array<Record<string, unknown>> }>();
    const rows = await mapLimit(scope, 8, async (model) => {
      try {
        const queue = record(await this.agent2api.routingQueue(model.id));
        if (!queue) return null;
        return {
          model: model.id,
          ordered: list(queue.ordered),
          blocked: list(queue.blocked),
        };
      } catch {
        return null;
      }
    });
    for (const row of rows) {
      if (!row) continue;
      if (row.ordered.length || row.blocked.length) queues.set(row.model, row);
    }

    // 账号 → 能服务的模型数
    const modelCount = new Map<string, number>();
    for (const [, queue] of queues) {
      const seen = new Set<string>();
      for (const entry of [...queue.ordered, ...queue.blocked]) {
        const id = str(entry.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        modelCount.set(id, (modelCount.get(id) ?? 0) + 1);
      }
    }

    const accounts: MeshAccountRow[] = [];
    const accountById = new Map<string, MeshAccountRow>();
    for (const raw of rawAccounts) {
      const id = str(raw.id) || str(raw.accountId);
      if (!id) continue;
      const credit = credits.get(id);
      const stat = statsById.get(id);
      const enabled = bool(raw.enabled, true);
      const requests = stat?.requests ?? 0;
      const errors = stat?.errors ?? 0;
      const credentialErrors = stat?.credentialErrors ?? 0;
      const capacityErrors = stat?.capacityErrors ?? 0;
      const lastUsedAt = stat?.lastUsedAt ?? null;
      const decided = decideAccountStatus({
        enabled,
        remaining: credit?.remaining ?? null,
        soonestExpiry: credit?.soonestExpiry ?? null,
        lastUsedAt,
        requests,
        errors,
        credentialErrors,
        capacityErrors,
        now,
        expiryWarnDays: this.expiryWarnDays,
        idleDays: this.idleDays,
      });
      const row: MeshAccountRow = {
        id,
        engine: "agent2api",
        provider: str(raw.provider) || "agent2api",
        name: str(raw.displayName) || str(raw.name) || str(raw.nickname) || id,
        enabled,
        priority: num(raw.priority),
        remaining: credit?.remaining ?? null,
        soonestExpiry: credit?.soonestExpiry ?? null,
        lastUsedAt,
        requests,
        errors,
        credentialErrors,
        capacityErrors,
        successRate: decided.successRate,
        modelCount: modelCount.get(id) ?? 0,
        status: decided.status,
        flags: decided.flags,
      };
      accounts.push(row);
      accountById.set(id, row);
    }

    // Magpie 侧只有 provider 级事实：没有单账号流量/额度。
    for (const provider of magpieAccounts) {
      const id = `magpie:${provider.engineId}`;
      accounts.push({
        id,
        engine: "magpie",
        provider: "magpie",
        name: provider.name,
        enabled: provider.enabled !== false,
        priority: null,
        remaining: null,
        soonestExpiry: null,
        lastUsedAt: null,
        requests: 0,
        errors: 0,
        credentialErrors: 0,
        capacityErrors: 0,
        successRate: null,
        modelCount: 0,
        status: provider.enabled === false ? "disabled" : "unknown",
        flags: ["provider 级，无账号明细"],
      });
    }

    const models: MeshModelRow[] = [];
    for (const [model, queue] of queues) {
      const cells: MeshModelCell[] = [];
      let available = 0;
      let blocked = 0;
      for (const entry of [...queue.ordered, ...queue.blocked]) {
        const accountId = str(entry.id);
        if (!accountId) continue;
        const state = str(entry.state) || "unknown";
        const isBlocked = HARD_BLOCKED.has(state);
        const account = accountById.get(accountId);
        if (isBlocked) blocked += 1;
        else available += 1;
        cells.push({
          accountId,
          name: account?.name || str(entry.name) || accountId,
          provider: str(entry.provider),
          state,
          blocked: isBlocked,
          remaining: account?.remaining ?? null,
          expiry: account?.soonestExpiry ?? null,
        });
      }
      models.push({ model, available, blocked, accounts: cells });
    }
    models.sort((left, right) => right.available - left.available || left.model.localeCompare(right.model));

    const actions = buildActions(accounts, now);
    const summary: MeshSummary = {
      accounts: accounts.length,
      enabled: accounts.filter((item) => item.enabled).length,
      disabled: accounts.filter((item) => !item.enabled).length,
      expiring: accounts.filter((item) => item.status === "expiring").length,
      idle: accounts.filter((item) => item.status === "idle").length,
      empty: accounts.filter((item) => item.status === "empty").length,
      degraded: accounts.filter((item) => item.status === "degraded").length,
      models: models.length,
      actions: actions.length,
    };

    const notes: string[] = [];
    if (stats.length === 0) notes.push("读不到引擎请求日志，账号流量/闲置判定会退化为「未知」");
    if (accounts.every((item) => item.engine !== "agent2api")) notes.push("Agent2API 没有返回账号");
    if (queues.size === 0) notes.push("引擎没有返回任何模型候选队列，矩阵为空");

    this.log(
      "info",
      `mesh: ${summary.accounts} 账号 / ${summary.models} 模型 / ${summary.actions} 个建议（临期 ${summary.expiring}、闲置 ${summary.idle}、无额度 ${summary.empty}、异常 ${summary.degraded}）`,
    );

    return {
      generatedAt: now,
      options: {
        usageDays: this.usageDays,
        expiryWarnDays: this.expiryWarnDays,
        idleDays: this.idleDays,
        maxModels: this.maxModels,
      },
      summary,
      accounts,
      models,
      actions,
      notes,
    };
  }

  private async computeManufacture(): Promise<MeshManufacture> {
    const [center, state] = await Promise.all([
      this.agent2api.checkinCenter().catch(() => ({})),
      this.agent2api.checkinState().catch(() => ({})),
    ]);
    const daily = record((center as Record<string, unknown>).daily) ?? {};
    const providers: MeshManufactureProvider[] = list(daily.providers).map((group) => {
      const done = num(group.doneCount) ?? 0;
      const total = num(group.totalCount) ?? list(group.accounts).length;
      return {
        id: str(group.id),
        label: str(group.label) || str(group.id),
        accounts: list(group.accounts).length,
        done,
        pending: Math.max(0, total - done),
      };
    });
    const todayDone = num(daily.todayDone) ?? providers.reduce((sum, item) => sum + item.done, 0);
    const todayEligible =
      num(daily.todayEligible) ?? providers.reduce((sum, item) => sum + item.accounts, 0);
    return {
      generatedAt: Date.now(),
      autoCheckin: bool((state as Record<string, unknown>).enabled, false),
      running: bool((state as Record<string, unknown>).running, false),
      providers,
      todayDone,
      todayEligible,
      note:
        todayEligible === 0
          ? "没有可签到的账号"
          : `今日已签 ${todayDone}/${todayEligible}；签到是免费额度的主要来源`,
    };
  }
}
