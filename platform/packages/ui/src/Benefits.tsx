import { useCallback, useEffect, useMemo, useState } from "react";
import OnboardLauncher from "./OnboardLauncher.js";
import { api, type AihotDeal, type BenefitItem, type BenefitsSnapshot, type DealsSnapshot } from "./api.js";
import { categoryLabel, freshnessLabel, obtainLabel, scoreTier } from "./deal-display.js";

const OBTAIN_FILTERS = [
  ["", "全部获取方式"],
  ["free", "直接白嫖"],
  ["conditional", "有条件"],
  ["trial", "试用"],
  ["lottery", "抽奖"],
  ["promo", "推广"],
] as Array<[string, string]>;

const CATEGORY_FILTERS = [
  ["", "全部领域"],
  ["ai", "AI 额度"],
  ["cloud", "云服务"],
  ["game", "游戏"],
  ["software", "软件"],
  ["goods", "实物"],
] as Array<[string, string]>;

/** 归一化平台名：小写 + 去掉非字母数字，让「Chutes.ai」和「chutes-ai」能对上。 */
function normKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function contextText(value: number | null): string {
  if (!value) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

/** 融合后的平台行：该平台的全部活动 + freellm provider 状态合在一起。 */
interface MergedProvider {
  key: string;
  name: string;
  deals: AihotDeal[];
  benefit?: BenefitItem;
}

/**
 * 福利聚合页：多源羊毛 feed + 免费 Provider 目录合成一张表。
 *
 * 以前是三个标签页（福利雷达 / Token 羊毛 / 免费额度监控），现在按平台归并：
 * 同一平台的多条活动、免费模型数、池内接入状态、一键接入入口都在同一行。
 * 数据来自 /api/deals（11 个源聚合，含 AIHOT 活动、雷达源、freellm provider）
 * 和 /api/benefits（provider 级池内状态），两边按归一化平台名 join。
 */
export default function Benefits() {
  const [deals, setDeals] = useState<DealsSnapshot | null>(null);
  const [benefits, setBenefits] = useState<BenefitsSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [obtain, setObtain] = useState("");
  const [category, setCategory] = useState("");
  const [source, setSource] = useState("");
  const [freebieOnly, setFreebieOnly] = useState(true);
  const [freshOnly, setFreshOnly] = useState(true);
  const [onlyPool, setOnlyPool] = useState(false);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [connecting, setConnecting] = useState<string | null>(null);
  const [launch, setLaunch] = useState<{ providerId: string; label: string } | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [dealData, benefitData] = await Promise.all([
        api.deals(),
        api.benefits().catch(() => ({ items: [], syncedAt: null, syncError: null }) as BenefitsSnapshot),
      ]);
      setDeals(dealData);
      setBenefits(benefitData);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    setBusy("sync");
    setError(null);
    setNotice(null);
    try {
      const [dealResult, benefitResult] = await Promise.allSettled([api.refreshDeals(), api.refreshBenefits()]);
      const parts: string[] = [];
      if (dealResult.status === "fulfilled") {
        const ok = dealResult.value.sources.filter((item) => item.ok).length;
        const failed = dealResult.value.sources.filter((item) => !item.ok);
        parts.push(
          failed.length
            ? `羊毛源 ${ok}/${dealResult.value.sources.length}（失败：${failed.map((item) => item.name).join("、")}）`
            : `羊毛源 ${ok} 个全部成功`,
        );
      }
      if (benefitResult.status === "fulfilled") parts.push(`Provider 目录 ${benefitResult.value.count} 家`);
      const rejected = [dealResult, benefitResult].filter((r) => r.status === "rejected");
      if (rejected.length) parts.push(`${rejected.length} 项同步失败`);
      setNotice(`同步完成：${parts.join(" · ")}`);
      await load();
    } finally {
      setBusy(null);
    }
  };

  const probeAll = async () => {
    setBusy("probe");
    setError(null);
    setNotice(null);
    try {
      const result = await api.probeAllBenefits();
      setNotice(`验证完成：通过 ${result.passed}/${result.total}，失败 ${result.failed}`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** 一键接入（引擎支持的 provider）：交给统一启动器处理 oauth / browser / sms / token。 */
  const connect = (row: MergedProvider) => {
    const deal = row.deals.find((item) => item.providerId);
    if (!deal?.providerId) {
      setError(`${row.name} 不在引擎支持的清单里，只能看活动页自行注册`);
      return;
    }
    setError(null);
    setNotice(null);
    setLaunch({ providerId: deal.providerId, label: row.name });
  };

  /** 密钥接入（freellm provider）：粘贴 API Key 直接入池。 */
  const submitToken = async (value: string) => {
    if (!launch) return;
    setWorking(launch.providerId);
    setError(null);
    setNotice(null);
    try {
      const result = await api.onboardWithToken({
        provider: launch.providerId,
        token: value,
        name: launch.label,
      });
      setNotice(
        `${launch.label} ${result.updated ? "密钥已更新" : "已接入"}（账号 ${result.accountId}），现在就能在网关 pool/ 调用`,
      );
      setLaunch(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
      throw e;
    } finally {
      setWorking(null);
    }
  };

  const connectBenefit = async (row: MergedProvider) => {
    const benefit = row.benefit;
    if (!benefit) return;
    const token = (keys[benefit.slug] || "").trim();
    if (!token) {
      setError("请先粘贴该平台的 API Key");
      return;
    }
    setConnecting(benefit.slug);
    setError(null);
    setNotice(null);
    try {
      const result = await api.connectBenefit({ slug: benefit.slug, token, name: benefit.provider });
      const mode =
        result.mode === "native"
          ? "原生 provider"
          : result.mode === "custom"
            ? "新建自定义 provider"
            : "复用自定义 provider";
      setNotice(`已接入 ${benefit.provider}（${mode}${result.models ? `，拉取 ${result.models} 个模型` : ""}）`);
      setKeys((prev) => ({ ...prev, [benefit.slug]: "" }));
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConnecting(null);
    }
  };

  const refreshModels = async (row: MergedProvider) => {
    if (!row.benefit) return;
    setConnecting(row.benefit.slug);
    setError(null);
    setNotice(null);
    try {
      const result = await api.refreshBenefitModels(row.benefit.slug);
      setNotice(
        result.models > 0
          ? `${row.benefit.provider}：已登记 ${result.models} 个模型`
          : `${row.benefit.provider}：上游没有返回模型（检查密钥或上游地址）`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConnecting(null);
    }
  };

  const probe = async (row: MergedProvider) => {
    if (!row.benefit) return;
    setConnecting(row.benefit.slug);
    setError(null);
    setNotice(null);
    try {
      const result = await api.probeBenefit(row.benefit.slug);
      setNotice(
        result.status === "ok"
          ? `${row.benefit.provider}：验证通过（${result.model}）`
          : `${row.benefit.provider}：验证失败（${result.error || "未知原因"}）`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConnecting(null);
    }
  };

  const dismiss = async (row: MergedProvider) => {
    if (!row.benefit) return;
    setError(null);
    setNotice(null);
    try {
      await api.dismissBenefit(row.benefit.slug);
      setNotice(`已清掉 ${row.benefit.provider}（之后同步不再恢复）`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // ---- 融合：deals 按平台分组，benefits 按归一化名并进来 ----
  const merged = useMemo(() => {
    const byKey = new Map<string, MergedProvider>();
    const benefitByKey = new Map<string, BenefitItem>();
    for (const benefit of benefits?.items ?? []) {
      for (const key of [normKey(benefit.provider), normKey(benefit.slug)]) {
        if (key && !benefitByKey.has(key)) benefitByKey.set(key, benefit);
      }
    }
    for (const deal of deals?.items ?? []) {
      const key = normKey(deal.provider) || deal.id;
      let row = byKey.get(key);
      if (!row) {
        row = { key, name: deal.provider, deals: [] };
        byKey.set(key, row);
      }
      row.deals.push(deal);
    }
    for (const [key, benefit] of benefitByKey) {
      const row = byKey.get(key);
      if (row) {
        row.benefit = benefit;
        // provider 目录的官方名优先展示（比活动标题里的简写更准）。
        row.name = benefit.provider;
      } else {
        byKey.set(key, { key, name: benefit.provider, deals: [], benefit });
      }
    }
    for (const row of byKey.values()) {
      row.deals.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
    }
    return [...byKey.values()].sort((left, right) => {
      const leftScore = left.deals[0]?.score ?? 0;
      const rightScore = right.deals[0]?.score ?? 0;
      if (leftScore !== rightScore) return rightScore - leftScore;
      return left.name.localeCompare(right.name, "zh-CN");
    });
  }, [deals, benefits]);

  const poolOf = useCallback((row: MergedProvider): boolean => {
    if (row.benefit?.poolStatus === "connected" || row.benefit?.poolStatus === "partial") return true;
    return row.deals.some((deal) => deal.inPool);
  }, []);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return merged.filter((row) => {
      const best = row.deals[0];
      if (obtain && !row.deals.some((deal) => deal.obtain === obtain)) return false;
      if (category && !row.deals.some((deal) => deal.category === category)) return false;
      if (source && !row.deals.some((deal) => deal.source === source)) return false;
      if (freebieOnly && !(row.benefit || row.deals.some((deal) => deal.isFreebie))) return false;
      if (freshOnly && !(row.benefit || row.deals.some((deal) => deal.isFresh && !deal.isExpired))) return false;
      if (onlyPool && !poolOf(row)) return false;
      if (!needle) return true;
      const haystack = [
        row.name,
        row.benefit?.tagline ?? "",
        ...row.deals.map((deal) => `${deal.title} ${deal.detail} ${deal.provider} ${(deal.codes ?? []).join(" ")}`),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [merged, query, obtain, category, source, freebieOnly, freshOnly, onlyPool, poolOf]);

  const stats = useMemo(() => {
    const inPool = merged.filter((row) => poolOf(row)).length;
    const connected = merged.filter((row) => row.benefit?.poolStatus === "connected").length;
    const freebieDeals = (deals?.items ?? []).filter((item) => item.isFreebie).length;
    return {
      providers: merged.length,
      dealCount: deals?.items.length ?? 0,
      freebieDeals,
      inPool,
      connected,
    };
  }, [merged, deals, poolOf]);

  const topSource = useMemo(() => {
    const sources = deals?.sources ?? [];
    const failed = sources.filter((item) => !item.ok);
    return { total: sources.length, failed };
  }, [deals]);

  return (
    <section className="stack">
      <div className="row">
        <h2>福利聚合</h2>
        <button className="secondary" disabled={busy !== null} onClick={() => void refresh()}>
          {busy === "sync" ? "同步中…" : "同步全部源"}
        </button>
        <button className="secondary" disabled={busy !== null} onClick={() => void probeAll()}>
          {busy === "probe" ? "验证中…" : "全部验证"}
        </button>
        <span className="muted small">
          {topSource.total
            ? `来源 ${topSource.total - topSource.failed.length}/${topSource.total} 正常`
            : "来源加载中…"}
          {benefits?.syncedAt ? ` · Provider 目录同步于 ${new Date(benefits.syncedAt).toLocaleString()}` : ""}
        </span>
      </div>

      <div className="row">
        <input
          type="search"
          placeholder="搜索平台、活动或兑换码…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select value={obtain} onChange={(event) => setObtain(event.target.value)} aria-label="获取方式">
          {OBTAIN_FILTERS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="领域">
          {CATEGORY_FILTERS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select value={source} onChange={(event) => setSource(event.target.value)} aria-label="来源">
          <option value="">全部来源</option>
          {(deals?.sources ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}（{item.count}）
            </option>
          ))}
        </select>
      </div>

      <div className="row">
        <button className={freebieOnly ? "" : "secondary"} onClick={() => setFreebieOnly((v) => !v)}>
          只看真福利（活动 {stats.freebieDeals}）
        </button>
        <button className={freshOnly ? "" : "secondary"} onClick={() => setFreshOnly((v) => !v)}>
          只看时效内
        </button>
        <button className={onlyPool ? "" : "secondary"} onClick={() => setOnlyPool((v) => !v)}>
          只看池内平台（{stats.inPool}）
        </button>
        <span className="muted small">
          平台 {rows.length}/{stats.providers} · 活动条目 {stats.dealCount} · 已接入 {stats.connected} 家 ·
          判定口径与推送共用同一套规则
        </span>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {launch ? (
        <OnboardLauncher
          providerId={launch.providerId}
          label={launch.label}
          onToken={submitToken}
          onComplete={load}
          onClose={() => setLaunch(null)}
        />
      ) : null}

      <div className="panel">
        <div className="panel-head">
          <h3>平台（{rows.length}）</h3>
          <span className="muted small">
            同一平台的活动、免费模型与池内状态合并在一行；有密钥入口的可直接粘贴 Key 接入。
          </span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>平台</th>
                <th>活动 / 福利</th>
                <th>获取方式</th>
                <th>判定</th>
                <th>时效</th>
                <th>价值</th>
                <th>你的池</th>
                <th>接入</th>
                <th>原文</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <ProviderRow
                  key={row.key}
                  row={row}
                  keys={keys}
                  setKeys={setKeys}
                  connecting={connecting}
                  working={working}
                  onConnect={connect}
                  onConnectBenefit={connectBenefit}
                  onRefreshModels={refreshModels}
                  onProbe={probe}
                  onDismiss={dismiss}
                />
              ))}
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="muted small">
                    没有符合条件的平台。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      {deals?.sources?.length ? (
        <div className="panel">
          <div className="panel-head">
            <h3>来源健康（{deals.sources.length}）</h3>
            <span className="muted small">每个源独立成败，失败不影响其它源</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>来源</th>
                  <th>状态</th>
                  <th>条目</th>
                  <th>最近同步</th>
                  <th>失败原因</th>
                </tr>
              </thead>
              <tbody>
                {deals.sources.map((item) => (
                  <tr key={item.id}>
                    <td className="small">
                      <a href={item.homepage} target="_blank" rel="noreferrer">
                        {item.name}
                      </a>
                    </td>
                    <td>
                      <span className={`badge ${item.ok ? "running" : "failed"}`}>{item.ok ? "正常" : "失败"}</span>
                    </td>
                    <td className="small">{item.count}</td>
                    <td className="small muted">{item.at ? new Date(item.at).toLocaleString() : "—"}</td>
                    <td className="small muted">{item.error || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** 单个平台行：多条活动折叠成首条 + 数量，池内状态优先取 provider 目录。 */
function ProviderRow({
  row,
  keys,
  setKeys,
  connecting,
  working,
  onConnect,
  onConnectBenefit,
  onRefreshModels,
  onProbe,
  onDismiss,
}: {
  row: MergedProvider;
  keys: Record<string, string>;
  setKeys: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  connecting: string | null;
  working: string | null;
  onConnect: (row: MergedProvider) => void;
  onConnectBenefit: (row: MergedProvider) => Promise<void>;
  onRefreshModels: (row: MergedProvider) => Promise<void>;
  onProbe: (row: MergedProvider) => Promise<void>;
  onDismiss: (row: MergedProvider) => Promise<void>;
}) {
  const best = row.deals[0];
  const benefit = row.benefit;
  const codes = best?.codes ?? [];
  const models = best?.models ?? [];
  const inPool =
    benefit?.poolStatus === "connected" ||
    benefit?.poolStatus === "partial" ||
    row.deals.some((deal) => deal.inPool);
  const onboardable = row.deals.some((deal) => deal.onboardable);
  const tier = best ? scoreTier(best.score ?? 0) : "low";
  const sourceNames = [...new Set(row.deals.map((deal) => deal.sourceName))];
  const primaryUrl = best?.url || benefit?.apiKeyUrl || "";
  const slug = benefit?.slug;

  return (
    <tr>
      <td>
        <div>{row.name}</div>
        {sourceNames.length ? <div className="muted small">{sourceNames.slice(0, 3).join(" · ")}</div> : null}
        {benefit?.protocols.length ? (
          <div className="muted small">{benefit.protocols.join(" / ")}</div>
        ) : null}
      </td>
      <td className="small">
        {best ? (
          <>
            <div>{best.title}</div>
            {best.face ? <div className="muted small">{best.face}</div> : null}
            {models.length ? <div className="muted small">{models.slice(0, 2).join("、")}</div> : null}
            {codes.length ? <div className="muted small mono">兑换码：{codes.join("、")}</div> : null}
            {row.deals.length > 1 ? (
              <div className="muted small">另有 {row.deals.length - 1} 条活动</div>
            ) : null}
          </>
        ) : (
          <>
            <div className="muted small">{benefit?.tagline || "—"}</div>
            {benefit ? (
              <div className="muted small">
                免费 {benefit.freeModels} 模型 · 上下文 {contextText(benefit.maxContext)}
              </div>
            ) : null}
          </>
        )}
      </td>
      <td className="small">{best ? obtainLabel(best.obtain) : "免费"}</td>
      <td className="small">
        {best ? (
          <>
            <span className={`badge ${tier === "high" ? "running" : tier === "mid" ? "starting" : "stopped"}`}>
              {best.isFreebie ? `真福利 ${best.score ?? 0}` : `非福利 ${best.score ?? 0}`}
            </span>
            <div className="muted small" title={best.reason}>
              {categoryLabel(best.category)} · {best.reason}
            </div>
          </>
        ) : (
          <span className="badge stopped">provider 级</span>
        )}
      </td>
      <td className="small">
        {best
          ? freshnessLabel({
              isExpired: best.isExpired,
              isStale: best.isStale,
              ageDays: best.ageDays,
              endsAt: best.endsAt,
            })
          : "常青"}
      </td>
      <td className="small">
        {best?.worth != null ? `≈ ${best.worth}` : best?.yuan != null ? `≈ ¥${best.yuan}` : "—"}
      </td>
      <td>
        {benefit?.poolStatus === "connected" ? (
          benefit.probeStatus === "ok" ? (
            <span className="badge running">已接入 · 已验证</span>
          ) : benefit.probeStatus === "failed" ? (
            <span className="badge stopped" title={benefit.probeError}>
              验证失败
            </span>
          ) : (
            <span className="badge running">已接入 · 待验证</span>
          )
        ) : benefit?.poolStatus === "partial" ? (
          <span className="badge stopped">待补模型</span>
        ) : inPool ? (
          <span className="badge running">池内 {row.deals.find((deal) => deal.inPool)?.accountCount ?? 0}</span>
        ) : onboardable ? (
          <span className="badge stopped">可接入</span>
        ) : (
          <span className="muted small">—</span>
        )}
      </td>
      <td>
        <div className="stack">
          {onboardable && !inPool ? (
            <button className="secondary small" disabled={working !== null} onClick={() => onConnect(row)}>
              {working === row.deals.find((deal) => deal.providerId)?.providerId ? "发起中…" : "一键接入"}
            </button>
          ) : null}
          {benefit ? (
            <form
              className="row"
              onSubmit={(event) => {
                event.preventDefault();
                void onConnectBenefit(row);
              }}
            >
              <input
                type="password"
                placeholder={benefit.poolStatus === "missing" ? "粘贴 API Key" : "新密钥（可选）"}
                value={keys[benefit.slug] || ""}
                onChange={(event) => setKeys((prev) => ({ ...prev, [benefit.slug]: event.target.value }))}
              />
              <button type="submit" disabled={connecting === benefit.slug || !(keys[benefit.slug] || "").trim()}>
                {connecting === benefit.slug ? "提交中…" : benefit.poolStatus === "missing" ? "接入" : "更新"}
              </button>
            </form>
          ) : null}
          {benefit?.poolStatus === "partial" ? (
            <button
              className="secondary small"
              disabled={connecting === benefit.slug}
              onClick={() => void onRefreshModels(row)}
            >
              {connecting === benefit.slug ? "拉取中…" : "拉取模型"}
            </button>
          ) : benefit?.poolStatus === "connected" ? (
            <button
              className="secondary small"
              disabled={connecting === benefit.slug}
              onClick={() => void onProbe(row)}
            >
              {connecting === benefit.slug ? "验证中…" : "验证"}
            </button>
          ) : null}
          {benefit ? (
            <button className="link small" onClick={() => void onDismiss(row)}>
              清掉
            </button>
          ) : null}
        </div>
      </td>
      <td className="small">
        {primaryUrl ? (
          <a href={primaryUrl} target="_blank" rel="noreferrer">
            原文
          </a>
        ) : (
          "—"
        )}
        {benefit?.apiKeyUrl ? (
          <>
            {" "}
            <a href={benefit.apiKeyUrl} target="_blank" rel="noreferrer">
              密钥
            </a>
          </>
        ) : null}
      </td>
    </tr>
  );
}
