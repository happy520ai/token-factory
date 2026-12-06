import type { AihotDealRecord, Store } from "@coding-hub/core";
import { fetchAihotFreeTokens, resolveProviderId, type AihotDeal } from "./aihot.js";

/**
 * AIHOT 福利（Token 羊毛）的同步与展示。
 *
 * 与 awesome-free-llm-apis 的 provider 清单互补：
 *   - 那边给的是「这家有免费 API，去创建 key」；
 *   - 这边给的是「具体哪个活动、领多少、怎么领、官方链接在哪、要不要实名」。
 * 两条数据源合并后，工厂既能回答「还有哪些免费 API 没接」，也能回答「现在有什么活动能薅」。
 */

type Log = (level: "info" | "warn", message: string) => void;

export interface AihotStatusItem extends AihotDealRecord {
  /** 工厂里是否已有这个 provider 的账号 */
  inPool: boolean;
  /** 账号数 */
  accountCount: number;
  /** 这个活动是否已过期 */
  expired: boolean;
  /** 引擎是否真的支持这个 provider（决定「接入」按钮是否可用） */
  onboardable: boolean;
}

/** 拉取并整体替换本地快照。 */
export async function syncAihotDeals(store: Store, log: Log): Promise<number> {
  const snapshot = await fetchAihotFreeTokens();
  const rows = snapshot.deals.map((deal) => toRecord(deal));
  store.replaceAihotDeals(rows);
  log("info", `AIHOT 羊毛同步完成：${rows.length} 条（来源 ${snapshot.sourceUrl}）`);
  return rows.length;
}

function toRecord(deal: AihotDeal): Omit<AihotDealRecord, "fetchedAt"> {
  return {
    id: deal.id,
    kind: deal.kind,
    title: deal.title,
    provider: deal.provider,
    detail: deal.detail,
    url: deal.url,
    evidence: deal.evidence,
    validity: deal.validity,
    label: deal.label,
    face: deal.face,
    yuan: deal.yuan,
    models: deal.models,
    endsAt: deal.endsAt,
    clientOnly: deal.clientOnly,
    desktopOnly: deal.desktopOnly,
    realName: deal.realName,
    studentOnly: deal.studentOnly,
    autoRenews: deal.autoRenews,
    verifiedAt: deal.verifiedAt,
    tags: deal.tags,
    providerId: resolveProviderId(deal.provider),
  };
}

/** 列表 + 与账号池的对照（哪家已经在池子里、哪家引擎真能接）。 */
export function listAihotDealsWithStatus(
  store: Store,
  engineProviderIds: string[] = [],
): {
  items: AihotStatusItem[];
  syncedAt: number | null;
} {
  const accounts = store.listAccounts().filter((item) => item.engine === "agent2api");
  const counts = new Map<string, number>();
  for (const account of accounts) {
    counts.set(account.provider, (counts.get(account.provider) || 0) + 1);
  }
  const engineSet = new Set(engineProviderIds);
  const now = Date.now();
  const items = store.listAihotDeals().map((deal) => {
    const accountCount = deal.providerId ? counts.get(deal.providerId) || 0 : 0;
    const expired = deal.endsAt ? Date.parse(deal.endsAt) < now : false;
    return {
      ...deal,
      inPool: accountCount > 0,
      accountCount,
      expired,
      onboardable: Boolean(deal.providerId) && engineSet.has(deal.providerId),
    };
  });
  return { items, syncedAt: store.aihotSyncedAt() };
}
