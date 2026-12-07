import { useCallback, useEffect, useMemo, useState } from "react";
import OnboardLauncher from "./OnboardLauncher.js";
import { api, type AihotDeal, type DealFilters, type DealsSnapshot, type OnboardCapability } from "./api.js";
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

/**
 * 福利雷达：多源聚合 + 统一判定。
 *
 * 一张表里混着几类东西，判定口径必须写在标题旁边而不是藏在详情里：
 *   - 获取方式（直接白嫖 / 有条件 / 抽奖 / 试用 / 推广 / 需付费）
 *   - 是否真福利（免费信号 + 可领取证据）
 *   - 时效（没过期、没过时）
 * 只有「真福利 + 时效内」默认置顶，其余按分数排。
 */
export default function RadarPanel() {
  const [data, setData] = useState<DealsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [obtain, setObtain] = useState("");
  const [category, setCategory] = useState("");
  const [source, setSource] = useState("");
  const [freebieOnly, setFreebieOnly] = useState(true);
  const [freshOnly, setFreshOnly] = useState(true);
  const [onlyPool, setOnlyPool] = useState(false);
  const [launch, setLaunch] = useState<{ providerId: string; label: string } | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  const filters: DealFilters = useMemo(
    () => ({
      q: query.trim() || undefined,
      obtain: obtain || undefined,
      category: category || undefined,
      source: source || undefined,
      freebieOnly: freebieOnly || undefined,
      freshOnly: freshOnly || undefined,
    }),
    [query, obtain, category, source, freebieOnly, freshOnly],
  );

  const load = useCallback(async () => {
    try {
      const snapshot = await api.deals(filters);
      setData(snapshot);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [filters]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.refreshDeals();
      const ok = result.sources.filter((item) => item.ok).length;
      const failed = result.sources.filter((item) => !item.ok);
      setNotice(
        failed.length
          ? `已同步 ${ok}/${result.sources.length} 个源；失败：${failed.map((item) => item.name).join("、")}`
          : `已同步 ${ok} 个源`,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const items = useMemo(() => {
    const all = data?.items ?? [];
    return onlyPool ? all.filter((item) => item.inPool) : all;
  }, [data, onlyPool]);

  const stats = useMemo(() => {
    const all = data?.items ?? [];
    return {
      shown: items.length,
      total: data?.total ?? all.length,
      freebie: all.filter((item) => item.isFreebie).length,
      fresh: all.filter((item) => item.isFresh).length,
      inPool: all.filter((item) => item.inPool).length,
    };
  }, [data, items]);

  /** 一键接入：交给统一启动器处理 oauth / browser / sms / token 四种方式。 */
  const connect = (deal: AihotDeal) => {
    if (!deal.providerId) {
      setError(`${deal.provider} 不在引擎支持的清单里，只能看活动页自行注册`);
      return;
    }
    setError(null);
    setNotice(null);
    setLaunch({ providerId: deal.providerId, label: deal.provider });
  };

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

  return (
    <section className="stack">
      <div className="row">
        <h2>福利雷达</h2>
        <button className="secondary" disabled={busy} onClick={() => void refresh()}>
          {busy ? "同步中…" : "立即同步"}
        </button>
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
          {(data?.sources ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}（{item.count}）
            </option>
          ))}
        </select>
      </div>

      <div className="row">
        <button className={freebieOnly ? "" : "secondary"} onClick={() => setFreebieOnly((v) => !v)}>
          只看真福利（{stats.freebie}）
        </button>
        <button className={freshOnly ? "" : "secondary"} onClick={() => setFreshOnly((v) => !v)}>
          只看时效内（{stats.fresh}）
        </button>
        <button className={onlyPool ? "" : "secondary"} onClick={() => setOnlyPool((v) => !v)}>
          只看池内平台（{stats.inPool}）
        </button>
        <span className="muted small">
          当前显示 {stats.shown} / {stats.total} 条 · 判定口径与推送共用同一套规则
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
          <h3>福利条目（{items.length}）</h3>
          <span className="muted small">获取方式 / 真福利 / 时效三道闸门与推送共用同一判定</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>来源</th>
                <th>平台</th>
                <th>活动</th>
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
              {items.map((deal: AihotDeal) => {
                const tier = scoreTier(deal.score ?? 0);
                const codes = deal.codes ?? [];
                const models = deal.models ?? [];
                return (
                  <tr key={deal.id}>
                    <td className="small muted">{deal.sourceName}</td>
                    <td>
                      <div>{deal.provider}</div>
                      {models.length ? (
                        <div className="muted small">{models.slice(0, 2).join("、")}</div>
                      ) : null}
                    </td>
                    <td className="small">
                      <div>{deal.title}</div>
                      {deal.detail ? <div className="muted small">{deal.detail.slice(0, 120)}</div> : null}
                      {codes.length ? (
                        <div className="muted small mono">兑换码：{codes.join("、")}</div>
                      ) : null}
                    </td>
                    <td className="small">{obtainLabel(deal.obtain)}</td>
                    <td className="small">
                      <span className={`badge ${tier === "high" ? "running" : tier === "mid" ? "starting" : "stopped"}`}>
                        {deal.isFreebie ? `真福利 ${deal.score ?? 0}` : `非福利 ${deal.score ?? 0}`}
                      </span>
                      <div className="muted small" title={deal.reason}>
                        {categoryLabel(deal.category)} · {deal.reason}
                      </div>
                    </td>
                    <td className="small">
                      {freshnessLabel({
                        isExpired: deal.isExpired,
                        isStale: deal.isStale,
                        ageDays: deal.ageDays,
                        endsAt: deal.endsAt,
                      })}
                    </td>
                    <td className="small">
                      {deal.worth != null ? `≈ ${deal.worth}` : deal.yuan != null ? `≈ ¥${deal.yuan}` : "—"}
                    </td>
                    <td>
                      {deal.inPool ? (
                        <span className="badge running">池内 {deal.accountCount}</span>
                      ) : deal.onboardable ? (
                        <span className="badge stopped">可接入</span>
                      ) : (
                        <span className="muted small">—</span>
                      )}
                    </td>
                    <td>
                      {deal.inPool ? (
                        <span className="muted small">—</span>
                      ) : !deal.onboardable ? (
                        <a href={deal.url} target="_blank" rel="noreferrer" className="small">
                          去官网领
                        </a>
                      ) : (
                        <button
                          className="secondary small"
                          disabled={working === deal.providerId}
                          onClick={() => connect(deal)}
                        >
                          {working === deal.providerId ? "发起中…" : "接入"}
                        </button>
                      )}
                    </td>
                    <td className="small">
                      {deal.url ? (
                        <a href={deal.url} target="_blank" rel="noreferrer">
                          原文
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                );
              })}
              {items.length === 0 ? (
                <tr>
                  <td colSpan={10} className="muted small">
                    没有符合条件的条目。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      {data?.sources?.length ? (
        <div className="panel">
          <div className="panel-head">
            <h3>来源健康（{data.sources.length}）</h3>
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
                {data.sources.map((item) => (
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
                    <td className="small muted">
                      {item.at ? new Date(item.at).toLocaleString() : "—"}
                    </td>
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
