/**
 * 每日模型目录同步 + 冷账号唤醒。
 *
 * 引擎自己就在刷目录（`backgroundTaskState.modelRefresh`，默认 1 小时一轮），但它
 * 只会用「那一家当前启用、且带凭证的账号」去打上游目录接口 —— 取不到账号就整家
 * `skipped / 当前没有可用的目录账号`（Agent2API
 * `core/providers/catalog_refresh.rs`）。后果是：一家账号全禁用时，它的清单停在
 * 最后一次成功那一版，上游下线的模型继续挂在 `/v1/models` 里（客户端打过去就是
 * 503），上游新放开的模型永远进不来。控制台看到的「有些模型用不了了」，多数是这一类。
 *
 * 这里补两段引擎自己补不了的活：
 *   1. 整表刷新后，把被跳过的家挑出来，从该家的**禁用账号**里挑一个临时启用，
 *      只点名这一家重刷，再用 `POST /api/models/test` 固定账号真打一次；
 *      答得上来就留着（它的模型从此进入目录、参与轮转），答不上来原样禁用回去。
 *      探针在上游记的是 `is_test=1`，不污染账号流量与闲置判定。
 *   2. 刷完让控制面丢掉合并目录缓存并让调度网重算，界面与路由同轮看到新清单。
 *
 * 所有写操作都走引擎 HTTP（引擎是唯一的库写入者），本模块不碰 agent2api.db。
 */

/** 引擎侧需要的最小接口，便于测试里替换成假实现。 */
export interface CatalogSyncEngine {
  refreshModels(options?: {
    providers?: string[];
    accounts?: Record<string, string>;
  }): Promise<Record<string, unknown>>;
  accounts(): Promise<CatalogSyncAccount[]>;
  models(): Promise<Array<{ id: string; ownedBy?: string | null }>>;
  updateAccount(id: string, changes: Record<string, unknown>): Promise<unknown>;
  testModel(input: { provider: string; model: string; accountId?: string }): Promise<Record<string, unknown>>;
}

export interface CatalogSyncAccount {
  engineId: string;
  provider: string;
  name: string;
  enabled: boolean;
  payload?: Record<string, unknown>;
}

export interface CatalogSyncStore {
  kvGetJson<T>(key: string, fallback: T): T;
  kvSetJson(key: string, value: unknown): void;
}

export interface CatalogSyncOptions {
  /** 是否做冷账号唤醒（关掉就只刷目录）。 */
  revive?: boolean;
  /** 单轮最多唤醒几家，避免整轮拖成分钟级。 */
  reviveLimit?: number;
  now?: () => number;
  log?: (level: "info" | "warn", message: string) => void;
}

export interface CatalogSyncProviderRow {
  provider: string;
  label: string;
  status: "refreshed" | "skipped" | "failed" | "unknown";
  message: string;
  count: number | null;
  /** 这一行本轮实际用去打目录的账号。 */
  accountId: string | null;
}

export interface CatalogSyncRevivalRow {
  provider: string;
  label: string;
  accountId: string;
  accountName: string;
  outcome: "revived" | "reverted" | "no-candidate" | "no-model" | "unavailable";
  model: string | null;
  detail: string;
  /** 探针不通的原因分类；`egress` 说明是本机出口而不是账号坏。 */
  category?: "ok" | "credential" | "egress" | "upstream" | "unknown";
}

export interface CatalogSyncReport {
  at: number;
  durationMs: number;
  refreshed: number;
  skipped: number;
  failed: number;
  /** 引擎聚合清单的模型条数。 */
  models: number;
  providers: CatalogSyncProviderRow[];
  /** 本轮因「没有可用目录账号」被跳过的家。 */
  gaps: string[];
  revival: CatalogSyncRevivalRow[];
  error: string | null;
}

export const CATALOG_SYNC_STATE_KEY = "catalog_sync_state";

/** 引擎逐家结果里表示「这家一个能打的账号都没有」的文案（前后端契约字符串）。 */
const NO_CATALOG_ACCOUNT_MESSAGE = "当前没有可用的目录账号";

function objects(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 把引擎的逐家结果归一成表格行，并挑出需要唤醒的家。 */
export function summarizeRefresh(
  payload: Record<string, unknown>,
): { rows: CatalogSyncProviderRow[]; gaps: string[]; models: number; refreshed: number; skipped: number; failed: number } {
  const rows = objects(payload.results).map((row) => {
    const status = text(row.status);
    return {
      provider: text(row.provider),
      label: text(row.providerLabel) || text(row.provider),
      status: (status === "refreshed" || status === "skipped" || status === "failed" ? status : "unknown") as
        CatalogSyncProviderRow["status"],
      message: text(row.message),
      count: count(row.count),
      accountId: typeof row.accountId === "string" ? row.accountId : null,
    };
  });
  return {
    rows,
    gaps: rows
      .filter((row) => row.status === "skipped" && row.message.includes(NO_CATALOG_ACCOUNT_MESSAGE))
      .map((row) => row.provider),
    models: objects(payload.models).length,
    refreshed: rows.filter((row) => row.status === "refreshed").length,
    skipped: rows.filter((row) => row.status === "skipped").length,
    failed: rows.filter((row) => row.status === "failed").length,
  };
}

/**
 * 一家里的唤醒候选：该家的禁用账号按 `added_at` 倒序取第一条（新导入的凭证通常
 * 比老的更活着），拿不到时间就退回列表顺序。只取一条，探针代价按家数而非账号数增长。
 */
export function reviveCandidate(
  accounts: CatalogSyncAccount[],
  provider: string,
): CatalogSyncAccount | null {
  const candidates = accounts.filter((account) => account.provider === provider && !account.enabled);
  if (!candidates.length) return null;
  const addedAt = (account: CatalogSyncAccount): number => {
    const raw = account.payload?.addedAt ?? account.payload?.added_at;
    return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
  };
  return [...candidates].sort((left, right) => addedAt(right) - addedAt(left))[0] ?? null;
}

/**
 * 跑一轮同步。引擎不可用时不抛错：把失败写进台账返回，调度器下一轮继续，
 * 免得一次上游抖动变成接口 500。
 */
export async function runCatalogSync(
  engine: CatalogSyncEngine,
  store: CatalogSyncStore,
  options: CatalogSyncOptions = {},
): Promise<CatalogSyncReport> {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  const revive = options.revive !== false;
  const reviveLimit = Math.max(0, options.reviveLimit ?? 12);
  const startedAt = now();

  const report: CatalogSyncReport = {
    at: startedAt,
    durationMs: 0,
    refreshed: 0,
    skipped: 0,
    failed: 0,
    models: 0,
    providers: [],
    gaps: [],
    revival: [],
    error: null,
  };

  let payload: Record<string, unknown>;
  try {
    payload = await engine.refreshModels();
  } catch (error) {
    report.error = (error as Error).message;
    report.durationMs = now() - startedAt;
    store.kvSetJson(CATALOG_SYNC_STATE_KEY, report);
    log("warn", `模型目录同步失败：${report.error}`);
    return report;
  }

  const summary = summarizeRefresh(payload);
  report.providers = summary.rows;
  report.gaps = summary.gaps;
  report.models = summary.models;
  report.refreshed = summary.refreshed;
  report.skipped = summary.skipped;
  report.failed = summary.failed;

  if (revive) {
    // 唤醒目标不能只看「目录刷新被跳过的家」：custom-* 的清单是用户自己声明的，
    // 根本不进引擎的刷新轮次，但账号全禁用时它的模型照样一个能打的账号都没有。
    // 所以把「账号全部禁用」的 provider 一并算进来（账号清单一并取好传下去）。
    let accounts: CatalogSyncAccount[] = [];
    let catalog: Array<{ id: string; ownedBy?: string | null }> = [];
    try {
      [accounts, catalog] = await Promise.all([engine.accounts(), engine.models()]);
    } catch (error) {
      log("warn", `冷账号唤醒跳过：读不到账号或模型清单（${(error as Error).message}）`);
    }
    const enabledProviders = new Set(
      accounts.filter((account) => account.enabled).map((account) => account.provider),
    );
    const starved = [...new Set(
      accounts.filter((account) => !account.enabled && !enabledProviders.has(account.provider)).map((account) => account.provider),
    )];
    const targets = [...new Set([...summary.gaps, ...starved])].slice(0, reviveLimit);
    if (starved.length && summary.gaps.length + starved.length > reviveLimit) {
      log("warn", `冷账号唤醒目标 ${summary.gaps.length + starved.length} 家，本轮只做前 ${targets.length} 家`);
    }
    const revival = await reviveGappedProviders(engine, targets, {
      limit: reviveLimit,
      log,
      labels: new Map(summary.rows.map((row) => [row.provider, row.label])),
      accounts,
      catalog,
    });
    report.revival = revival;
    // 唤醒过程中又刷过几家，重算一次汇总，台账与界面才对得上。
    const recount = new Set(revival.filter((row) => row.outcome === "revived").map((row) => row.provider));
    if (recount.size) {
      report.providers = report.providers.map((row) =>
        recount.has(row.provider) ? { ...row, status: "refreshed", message: "唤醒冷账号后刷新成功" } : row,
      );
      report.refreshed += recount.size;
      report.skipped -= recount.size;
    }
  }

  report.durationMs = now() - startedAt;
  store.kvSetJson(CATALOG_SYNC_STATE_KEY, report);
  const revived = report.revival.filter((row) => row.outcome === "revived").length;
  log(
    revived || report.failed ? "warn" : "info",
    `模型目录同步：成功 ${report.refreshed}、跳过 ${report.skipped}、失败 ${report.failed}，`
      + `清单 ${report.models} 条；冷账号唤醒 ${revived} 家`,
  );
  return report;
}

/**
 * 冷账号唤醒：一家一家来，**先探针后启用**。
 *
 * 顺序有讲究：先在禁用态用 `models/test` 点名打一次（引擎支持 pinned account），
 * 通了就直接启用，路由不会碰到一条没验证过的账号；不通才临时启用、点名重刷这一家
 * 的目录、再验一次（禁用态被引擎改派给别家账号时 `account_id` 对不上，那次成功
 * 不算这条账号的证据），仍不通就原样禁用回去。全程串行，避免与引擎自己的刷新抢同一家。
 */
async function reviveGappedProviders(
  engine: CatalogSyncEngine,
  targets: string[],
  context: {
    limit: number;
    labels: Map<string, string>;
    accounts: CatalogSyncAccount[];
    catalog: Array<{ id: string; ownedBy?: string | null }>;
    log: (level: "info" | "warn", message: string) => void;
  },
): Promise<CatalogSyncRevivalRow[]> {
  const rows: CatalogSyncRevivalRow[] = [];
  const { accounts, catalog } = context;
  for (const provider of targets.slice(0, context.limit)) {
    const label = context.labels.get(provider) || provider;
    const candidate = reviveCandidate(accounts, provider);
    if (!candidate) {
      rows.push({
        provider, label, accountId: "", accountName: "",
        outcome: "no-candidate", model: null,
        detail: "该家没有禁用账号可试（从未导入或已全部删除）",
      });
      continue;
    }
    const base: Omit<CatalogSyncRevivalRow, "outcome" | "model" | "detail"> = {
      provider, label, accountId: candidate.engineId, accountName: candidate.name,
    };
    const model = pickProbeModel(catalog, provider);
    if (!model) {
      rows.push({ ...base, outcome: "no-model", model: null, detail: "目录里没有该家的模型，无法探针，账号保持禁用" });
      continue;
    }
    try {
      const before = await probeAccount(engine, provider, model, candidate.engineId);
      if (before.answered) {
        await engine.updateAccount(candidate.engineId, { enabled: true });
        rows.push({ ...base, outcome: "revived", model, detail: `禁用态点名探针即通过（${before.detail}）`, category: "ok" });
        context.log("info", `冷账号唤醒：${candidate.name}（${provider}）可用，其模型重新可路由`);
        continue;
      }
      await engine.updateAccount(candidate.engineId, { enabled: true });
      // 插件类 provider 的清单要靠账号去上游拉，所以启用后点名补刷一次这一家。
      const scoped = await engine.refreshModels({ providers: [provider], accounts: { [provider]: candidate.engineId } });
      const scopedRow = summarizeRefresh(scoped).rows.find((row) => row.provider === provider);
      const after = await probeAccount(engine, provider, model, candidate.engineId);
      if (after.answered) {
        rows.push({ ...base, outcome: "revived", model, detail: `启用后探针通过（${after.detail}）`, category: "ok" });
        context.log("info", `冷账号唤醒：${candidate.name}（${provider}）可用，其模型重新可路由`);
        continue;
      }
      await engine.updateAccount(candidate.engineId, { enabled: false }).catch(() => undefined);
      const detail = scopedRow?.status === "failed"
        ? `目录刷新失败：${scopedRow.message}；探针 ${after.detail}`
        : `探针 ${after.detail}`;
      rows.push({ ...base, outcome: "reverted", model, detail, category: after.category });
      context.log(
        after.category === "egress" ? "warn" : "info",
        after.category === "egress"
          ? `冷账号唤醒暂停：${candidate.name}（${provider}）出口不通（本机代理/直连问题），账号未判定为坏`
          : `冷账号唤醒失败：${candidate.name}（${provider}）探针不通，已恢复禁用`,
      );
    } catch (error) {
      await engine.updateAccount(candidate.engineId, { enabled: false }).catch(() => undefined);
      rows.push({ ...base, outcome: "unavailable", model, detail: (error as Error).message });
      context.log("warn", `冷账号唤醒异常：${provider} → ${(error as Error).message}`);
    }
  }
  return rows;
}

/** 目录里该家的第一个模型名，用作探针目标（`owned_by` 就是 provider id）。 */
export function pickProbeModel(
  catalog: Array<{ id: string; ownedBy?: string | null }>,
  provider: string,
): string | null {
  const wanted = provider.toLowerCase();
  return catalog.find((model) => (model.ownedBy ?? "").toLowerCase() === wanted)?.id ?? null;
}

/**
 * 固定账号打一次。「成功」还要求响应里的 `account_id` 就是这条账号 —— 引擎在账号
 * 被禁用或不可用时会改派别家，那种成功不能当作这条账号还能用的证据。
 */
async function probeAccount(
  engine: CatalogSyncEngine,
  provider: string,
  model: string,
  accountId: string,
): Promise<{ answered: boolean; detail: string; category: CatalogSyncRevivalRow["category"] }> {
  try {
    const tested = await engine.testModel({ provider, model, accountId });
    const served = text(tested.account_id);
    const answered = tested.success === true && (!served || served === accountId);
    const status = typeof tested.status === "number" ? `HTTP ${tested.status}` : "无状态";
    const mismatch = served && served !== accountId ? `，实际由 ${served} 承载` : "";
    const raw = text(tested.error) || (tested.error ? JSON.stringify(tested.error) : "");
    const detail = `${status}${mismatch}${raw ? ` ${raw}` : ""}`;
    return { answered, detail, category: answered ? "ok" : classifyProbe(raw, tested.status) };
  } catch (error) {
    return { answered: false, detail: (error as Error).message, category: classifyProbe((error as Error).message) };
  }
}

/**
 * 探针不通的原因分类：`egress`（本机出口/代理不通）不是账号坏了，重开代理就会好；
 * `credential`（401/402/403、账号被封）才需要重新登录或换号；`upstream` 是上游自身
 * 5xx。把这三种混在一起，就会把「v2rayN 没开」误记成「这批账号都死了」。
 */
export function classifyProbe(errorText: string, status?: unknown): CatalogSyncRevivalRow["category"] {
  const haystack = `${errorText} ${typeof status === "number" ? status : ""}`.toLowerCase();
  if (/401|402|403|unauthorized|forbidden|invalid (api )?key|account has been blocked|余额|quota/.test(haystack)) {
    return "credential";
  }
  if (/tunnel error|tcp connect error|dns error|connection refused|10061|11001|proxy|经代理|直连|econnrefused|fetch failed/.test(haystack)) {
    return "egress";
  }
  if (/5\d\d|timeout|timed out/.test(haystack)) return "upstream";
  return "unknown";
}

/** 上一轮台账（无台账时返回 null），给界面和 `GET /api/models/sync` 用。 */
export function lastCatalogSync(store: CatalogSyncStore): CatalogSyncReport | null {
  return store.kvGetJson<CatalogSyncReport | null>(CATALOG_SYNC_STATE_KEY, null);
}
