import type { Publication } from "./account-models-api.js";
import type { WorkBoardCatalogAccount } from "./api.js";

export interface AccountModelRow {
  /** 网关上的模型名（引擎对外 id）。 */
  model: string;
  /** 提供商自己的模型 id；与对外名不同时才有。 */
  ownModel: string | null;
  name: string;
  available: boolean;
  reason: string | null;
    /** 已存在的记录（勾选记录，含被取消的）。 */
  publication: Publication | null;
  /** 账号被禁用时不可勾选，但允许取消已有勾选。 */
  accountDisabled: boolean;
  /** 目录外仍存在的记录（防僵尸），可取消勾选。 */
  registryOnly: boolean;
}

export interface AccountModelPlanItem {
  model: string;
  enabled: boolean;
}

export interface AccountModelPlan {
  items: AccountModelPlanItem[];
  /** 取消勾选项数量，供 confirm 提示影响面。 */
  disabling: number;
  enabling: number;
}

/** 草稿覆盖：model -> 目标勾选态；未覆盖时取 publication.enabled。 */
export type DraftOverrides = Map<string, boolean>;

export const PAGE_SIZE = 60;

/** Magpie catalog.id 带 magpie: 前缀；focusAccount 传的是去掉前缀的 engineId。 */
export function focusCatalogId(engine: string, accountId: string): string {
  return engine === "magpie" ? `magpie:${accountId}` : accountId;
}

/** 网关上的公开名：映射保留原模型名（Agent2API 是 `pool/<模型>`，Magpie 是 `magpie/<模型>`）。 */
export function mappingGatewayName(engine: string, model: string): string {
  return engine === "magpie" ? `magpie/${model}` : `pool/${model}`;
}

export type MappingState = "mapped" | "withdrawn" | "untouched";

export interface MappingSummary {
  state: MappingState;
  /** 此刻为这个模型服务的勾选账号数。 */
  accounts: number;
}

/**
 * 一个模型在映射里的现状，由全部账号的勾选记录汇总：
 * - mapped：至少一个账号被勾选，网关上这个名字只由这些账号服务；
 * - withdrawn：勾选过又被全部取消（显式撤下）；
 * - untouched：只有失败的尝试记录，从没成功加入过，等同没动过。
 */
export function mappingSummary(
  publications: Array<Publication>,
  engine: string,
  model: string,
): MappingSummary {
  const rows = publications.filter(
    (publication) =>
      publication.scope === "model" &&
      publication.engine === engine &&
      publication.model.toLowerCase() === model.toLowerCase(),
  );
  const accounts = rows.filter((publication) => publication.enabled).length;
  if (accounts > 0) return { state: "mapped", accounts };
  if (rows.some((publication) => publication.verifiedAt !== null)) return { state: "withdrawn", accounts };
  return { state: "untouched", accounts };
}

/** scope 语义映射：model=原模型名下的多账号映射，provider=提供商密钥池（不固定单 key），account=旧的按账号固定。 */
export function scopeLabel(scope: "account" | "provider" | "model"): string {
  if (scope === "model") return "原模型名 · 多账号映射";
  return scope === "account" ? "固定账号" : "提供商密钥池（不固定单 key）";
}

export function buildAccountRows(
  account: WorkBoardCatalogAccount,
  publications: Publication[],
): AccountModelRow[] {
  const accountPublications = publications.filter((pub) => pub.accountId === account.id);
  const pubByModel = new Map<string, Publication>();
  for (const pub of accountPublications) pubByModel.set(pub.model.toLowerCase(), pub);
  const rows: AccountModelRow[] = account.models.map((model) => {
    const pub = pubByModel.get(model.id.toLowerCase()) ?? null;
    return {
      model: model.id,
      ownModel: model.ownModel && model.ownModel !== model.id ? model.ownModel : null,
      name: model.name ?? model.id,
      available: model.available,
      reason: model.reason ?? null,
      publication: pub,
      accountDisabled: !account.enabled,
      registryOnly: false,
    };
  });
  // 未在 catalog 但 registry 仍有 publication：追加可撤下，防僵尸。
  const known = new Set(account.models.map((model) => model.id.toLowerCase()));
  for (const pub of accountPublications) {
    if (known.has(pub.model.toLowerCase())) continue;
    rows.push({
      model: pub.model,
      ownModel: null,
      name: pub.model,
      available: true,
      reason: null,
      publication: pub,
      accountDisabled: !account.enabled,
      registryOnly: true,
    });
  }
  return rows;
}

/** 目标勾选态：草稿覆盖优先，否则取 publication.enabled。 */
export function targetEnabled(row: AccountModelRow, drafts: DraftOverrides): boolean {
  if (drafts.has(row.model)) return drafts.get(row.model)!;
  return row.publication?.enabled ?? false;
}

/** 复选框是否可操作：账号禁用时只允许取消已有勾选。 */
export function checkboxInteractive(row: AccountModelRow): boolean {
  if (row.accountDisabled) return row.publication?.enabled === true;
  return true;
}

/** 由目标态推导整账号待保存计划：只包含 target != 当前勾选态的项。 */
export function planForAccount(rows: AccountModelRow[], drafts: DraftOverrides): AccountModelPlan {
  const items: AccountModelPlanItem[] = [];
  let enabling = 0;
  let disabling = 0;
  for (const row of rows) {
    const target = targetEnabled(row, drafts);
    const current = row.publication?.enabled ?? false;
    if (target === current) continue;
    if (target && row.accountDisabled) continue;
    items.push({ model: row.model, enabled: target });
    if (target) enabling += 1;
    else disabling += 1;
  }
  return { items, enabling, disabling };
}

export function filterAccountModels(
  rows: AccountModelRow[],
  query: string,
): AccountModelRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter(
    (row) =>
      row.model.toLowerCase().includes(q) ||
      row.name.toLowerCase().includes(q) ||
      (row.publication?.alias.toLowerCase().includes(q) ?? false),
  );
}

/** 一次最多显示 60 条，避免上千 DOM；分页只对当前筛选结果切片。 */
export function paginateAccountModels<T>(rows: T[], page: number, size = PAGE_SIZE): T[] {
  const start = Math.max(0, (page - 1) * size);
  return rows.slice(start, start + size);
}

export function totalPages(rows: number, size = PAGE_SIZE): number {
  if (rows <= 0) return 1;
  return Math.max(1, Math.ceil(rows / size));
}

/** 实测状态：成功/失败/未验证。与勾选状态分列：已加入但新测试失败仍显示失败。 */
export function probeStatus(row: AccountModelRow): { label: string; cls: string } {
  const probe = row.publication?.lastProbe;
  if (!probe) return { label: "未验证", cls: "pending" };
  return probe.ok ? { label: "成功", cls: "ok" } : { label: "失败", cls: "bad" };
}

/**
 * 勾选状态 badge：这个账号是否在该模型的映射里。
 * 已加入 / 未加入；模型被全部取消勾选后显示「已撤下」。
 */
export function publishedStatus(row: AccountModelRow, mapping?: MappingSummary): { label: string; cls: string } {
  if (row.publication?.enabled) return { label: "已加入", cls: "published" };
  if (mapping?.state === "withdrawn") return { label: "已撤下", cls: "unpublished" };
  return { label: "未加入", cls: "unpublished" };
}

/**
 * 模型格里的「证据」提示。调度网没有这条账号×模型的目录证据时，本账号自己的
 * 实测结果优先：实测成功过就不再写「需实测」，实测失败则把失败摆在眼前。
 * 目录本身有证据时返回 null（状态列已足够）。
 */
export function catalogEvidence(
  row: AccountModelRow,
): { label: string; ok: boolean; title: string | null } | null {
  if (row.registryOnly) {
    return { label: "目录外记录", ok: false, title: "该模型已不在账号目录里，但勾选记录仍在，可取消勾选。" };
  }
  if (row.available) return null;
  const probe = row.publication?.lastProbe;
  if (probe?.ok) {
    return {
      label: "本账号实测可用",
      ok: true,
      title: "调度网没有这条账号×模型的目录证据，但用这条账号真实推理成功过（时间见状态列）。",
    };
  }
  return {
    label: probe ? "目录未证实 · 本账号实测失败" : "目录未证实 · 需实测",
    ok: false,
    title: row.reason,
  };
}

export function probeMeta(row: AccountModelRow): {
  time: string | null;
  ms: number | null;
  error: string | null;
} {
  const probe = row.publication?.lastProbe;
  if (!probe) return { time: null, ms: null, error: null };
  return {
    time: probe.checkedAt > 0 ? new Date(probe.checkedAt).toLocaleString() : null,
    ms: probe.ms > 0 ? probe.ms : null,
    error: probe.ok ? null : probe.message || null,
  };
}

/** 行级 scope：优先记录里的实际语义，否则账号级。 */
export function rowScope(
  row: AccountModelRow,
  accountScope: "account" | "provider",
): "account" | "provider" | "model" {
  return row.publication?.scope ?? accountScope;
}

/** 串行处理计划项：第 n 项/m 进度由调用方维护，不能 Promise.all 全发。 */
export async function runSerial<T, R>(
  items: T[],
  run: (item: T, index: number, total: number) => Promise<R>,
  onProgress?: (index: number, total: number) => void,
): Promise<Array<{ item: T; ok: boolean; result?: R; error?: string }>> {
  const results: Array<{ item: T; ok: boolean; result?: R; error?: string }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    try {
      const result = await run(item, index, items.length);
      results.push({ item, ok: true, result });
    } catch (error) {
      results.push({ item, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    onProgress?.(index + 1, items.length);
  }
  return results;
}

/** 取消勾选的确认文案：数量与影响面。 */
export function disablingConfirmText(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? "将把 1 个账号移出映射；如果某模型的账号因此被全部移出，网关上该模型会被撤下。确定继续？"
    : `将把 ${count} 个账号移出映射；如果某模型的账号因此被全部移出，网关上该模型会被撤下。确定继续？`;
}

export function engineLabel(engine: string): string {
  return engine === "magpie" ? "Magpie" : engine === "agent2api" ? "Agent2API" : engine;
}
