import { useEffect, useState } from "react";
import Icon from "./Icon.js";
import { api, type ModelUsageSnapshot } from "./api.js";
import { dailyUsage, topModels } from "./overview-data.js";

const numberFormat = new Intl.NumberFormat("zh-CN");
const compactFormat = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export default function OverviewUsage({ onOpenUsage }: { onOpenUsage: () => void }) {
  const [snapshot, setSnapshot] = useState<ModelUsageSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let fetching = false;
    setBusy(true);
    const load = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const next = await api.usageModels(7);
        if (!cancelled) { setSnapshot(next); setError(null); }
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        fetching = false;
        if (!cancelled) setBusy(false);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [reload]);

  const daily = snapshot ? dailyUsage(snapshot) : [];
  const hasDaily = daily.some((day) => day.magpie !== null || day.agent2api !== null);
  const maximum = Math.max(1, ...daily.flatMap((day) => [day.magpie ?? 0, day.agent2api ?? 0]));
  const models = snapshot ? topModels(snapshot) : [];
  const empty = busy ? "正在读取引擎用量…" : error ? "用量暂不可用，可重试读取。" : "暂无用量记录，发生调用后将在这里显示。";

  return (
    <section className="overview-usage stack" aria-label="引擎用量可视化" aria-busy={busy}>
      <div className="overview-section-head">
        <div><h3>用量洞察</h3><p className="muted small">引擎独立快照 · 每分钟同步 · 与网关 24h 指标分开统计</p></div>
        <button className="overview-link" disabled={busy} onClick={() => setReload((value) => value + 1)}><Icon name="refresh" />{busy ? "读取中" : "刷新图表"}</button>
      </div>
      {error ? <p className="notice error-text small" role="status">{snapshot ? "图表同步失败，保留上次快照：" : "图表读取失败："}{error}</p> : null}
      <div className="overview-charts">
        <div className="panel trend-panel">
          <div className="panel-head"><div><h3 className="icon-title"><Icon name="usage" />近 7 日请求趋势</h3><p className="muted small">按接口日期（UTC）分组 · 今日尚未结束</p></div><span className="subtle-label">次 / 日</span></div>
          {hasDaily ? (
            <>
              <div className="chart-legend"><span><i className="legend-dot magpie" />Magpie</span><span><i className="legend-dot agent2api" />Agent2API</span></div>
              <div className="daily-chart" role="group" aria-label="近七日各引擎每日请求量；虚线表示无记录">
                <div className="chart-scale" aria-hidden="true"><span>{compactFormat.format(maximum)}</span><span>{compactFormat.format(maximum / 2)}</span><span>0</span></div>
                <div className="daily-columns">
                  {daily.map((day) => (
                    <div className="daily-column" key={day.date}>
                      <div className="daily-bars">
                        {(["magpie", "agent2api"] as const).map((engine) => {
                          const value = day[engine];
                          const label = `${day.date} ${engine === "magpie" ? "Magpie" : "Agent2API"}：${value === null ? "无记录" : `${numberFormat.format(value)} 次请求`}`;
                          return <div key={engine} className={`daily-bar ${engine}${value === null ? " is-missing" : value === 0 ? " is-zero" : ""}`} style={{ height: value !== null && value > 0 ? `${(value / maximum) * 100}%` : undefined }} tabIndex={0} role="img" aria-label={label}><span className="bar-tooltip" role="tooltip">{label}</span></div>;
                        })}
                      </div>
                      <span className="day-label">{day.date.slice(5).replace("-", "/")}</span>
                    </div>
                  ))}
                </div>
              </div>
              <p className="muted small chart-caption">悬停或聚焦柱形查看数值；虚线为无记录，不按零计算。</p>
            </>
          ) : <ChartEmpty icon="usage" message={empty} />}
          <div className="panel-foot"><span className="muted small">两侧引擎分别展示，不作为网关请求总量。</span><button className="overview-link" onClick={onOpenUsage}>查看日报 <span aria-hidden="true">→</span></button></div>
        </div>
        <div className="panel models-panel">
          <div className="panel-head"><div><h3 className="icon-title"><Icon name="model" />模型 Token Top 5</h3><p className="muted small">最近 {snapshot?.windowDays ?? 7} 天 · 按已记录 Token 排序</p></div><span className="subtle-label">TOKEN</span></div>
          {models.length ? (
            <ol className="model-ranking">
              {models.map((model, index) => (
                <li key={model.model}>
                  <div className="model-rank-label"><span className="rank-index">{String(index + 1).padStart(2, "0")}</span><span className="rank-name" title={`${model.name} · ${model.engines.join(" / ")}`}>{model.name}</span><strong title={`${numberFormat.format(model.totalTokens)} Token`}>{compactFormat.format(model.totalTokens)}</strong><span className="rank-share">{(model.tokenShare * 100).toFixed(1)}%</span></div>
                  <div className="model-bar-track" role="meter" aria-label={`${model.name} 占已记录模型 Token 的比例`} aria-valuenow={Number((model.tokenShare * 100).toFixed(1))} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${model.tokenShare * 100}%` }} /></div>
                </li>
              ))}
            </ol>
          ) : <ChartEmpty icon="model" message={empty} />}
          <div className="panel-foot"><span className="muted small">占比以全部已记录模型 Token 为分母。</span><button className="overview-link" onClick={onOpenUsage}>全部模型 <span aria-hidden="true">→</span></button></div>
        </div>
      </div>
      {snapshot?.notes.length ? <div className="chart-notes muted small">{snapshot.notes.map((note, index) => <p key={index}>{note}</p>)}</div> : null}
    </section>
  );
}

function ChartEmpty({ icon, message }: { icon: "usage" | "model"; message: string }) {
  return <div className="chart-empty"><Icon name={icon} /><p>{message}</p></div>;
}
