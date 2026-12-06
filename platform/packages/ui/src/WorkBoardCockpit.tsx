import { useEffect, useMemo, useState } from "react";
import { api, type ModelUsageSnapshot, type RoutingPolicySnapshot, type WorkBoardHistory, type WorkBoardHistoryGrain, type WorkBoardSnapshot, type WorkBoardSupply } from "./api.js";
import Icon, { type IconName } from "./Icon.js";
import { consumptionRows, measuredSpeeds, rankConsumption, recordedOutputTokens, type ConsumptionGroup, type ConsumptionMetric } from "./workboard-insights.js";
import { useReducedMotion, useTicker, useTweenNumber } from "./workboard-motion.js";

const numberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const compactFormat = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const loadPolicy = () => api.routingPolicy();
const loadCosts = () => api.usageModels(7);
const modeNames: Record<RoutingPolicySnapshot["mode"], string> = {
  expiry: "临期优先", spread: "均衡消耗", idle: "等待供给", error: "策略异常", manual: "手动优先",
};

function count(value: number | null | undefined, compact = false): string {
  return value == null || !Number.isFinite(value) ? "—" : (compact ? compactFormat : numberFormat).format(value);
}

function duration(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
}

function rate(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? "—" : `${(value * 100).toFixed(1)}%`;
}

function useAuxiliary<T>(load: () => Promise<T>, revision: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void load().then((next) => {
      if (!cancelled) { setData(next); setError(null); }
    }).catch((reason: unknown) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [load, revision]);
  return { data, error, loading };
}

export function WorkBoardMetrics({ snapshot }: { snapshot: WorkBoardSnapshot | null }) {
  const summary = snapshot?.summary;
  const output = summary?.measuredUsageRequests !== undefined
    ? summary.outputTokens ?? null
    : snapshot ? recordedOutputTokens(snapshot.supplies) : null;
  const stats: Array<{ name: string; icon: IconName; value: number | null; unit?: string; note: string; accent?: boolean; compact?: boolean; kind?: "count" | "duration" | "rate" }> = [
    { name: "输出速度", icon: "requests", value: summary?.tokensPerSecond ?? null, unit: "tok/s", note: "Agent2API · 有效输出 /（耗时 − 首响应）", accent: true },
    { name: "首响应", icon: "clock", value: summary?.avgTtftMs ?? null, note: `引擎 TTFB · 总耗时 ${duration(summary?.avgMs)}`, kind: "duration" },
    { name: "请求数", icon: "usage", value: summary?.requests ?? null, note: `错误 ${count(summary?.errors)} · 进行中 ${count(summary?.active)}` },
    { name: "成功率", icon: "success", value: summary?.successRate ?? null, note: "窗口内成功 / 总请求", kind: "rate" },
    { name: "输出 Token", icon: "model", value: output, unit: "token", note: `${count(summary?.measuredUsageRequests ?? 0)} 次用量已测 · ${count(summary?.missingUsageRequests ?? summary?.requests)} 次缺测`, compact: true },
    { name: "缓存命中", icon: "model", value: summary?.cacheReadTokens ?? null, unit: "token", note: "缓存读取量 · 仅显示上游实测", compact: true },
    { name: "总消耗", icon: "usage", value: summary?.totalTokens ?? null, unit: "token", note: "非缓存输入 + 缓存命中 + 输出 · 实测", compact: true },
    { name: "接入账号", icon: "accounts", value: summary?.accounts ?? null, note: `有供给 ${count(summary?.trafficAccounts)} 账号 / ${count(summary?.models)} 模型` },
  ];
  return <div className="wb-metrics" aria-label="当前筛选的关键指标">
    {stats.map((stat) => <div className={`wb-stat${stat.accent ? " is-primary" : ""}`} key={stat.name}>
      <div className="wb-stat-label"><Icon name={stat.icon} />{stat.name}</div>
      <div className="wb-stat-value"><AnimatedMetricValue value={stat.value} compact={stat.compact} kind={stat.kind} />{stat.unit ? <small>{stat.unit}</small> : null}</div>
      <div className="wb-stat-note">{stat.note}</div>
    </div>)}
  </div>;
}

export default function WorkBoardCockpit({ snapshot, loading, stale, modelFilter, engine = "all", streamState = "fallback" }: {
  snapshot: WorkBoardSnapshot | null;
  loading: boolean;
  stale: boolean;
  modelFilter: string;
  engine?: "all" | "agent2api" | "magpie";
  streamState?: "connecting" | "live" | "fallback";
}) {
  const [revision, setRevision] = useState(0);
  const policy = useAuxiliary(loadPolicy, revision);
  const costs = useAuxiliary(loadCosts, revision);
  return <section className="wb-cockpit" aria-label="工作看板可视化驾驶舱">
    <div className="wb-section-head">
      <div><span className="wb-eyebrow">PERFORMANCE & CONSUMPTION</span><h3>供给运行态势</h3></div>
      <span className={`wb-scope${stale ? " is-stale" : ""}`}>{stale ? "上次筛选结果 · 更新中" : "随上方筛选联动"}</span>
    </div>
    <LiveRequestPulse snapshot={snapshot} loading={loading} streamState={streamState} />
    <div className="wb-chart-grid" aria-busy={loading}>
      <SpeedComparison supplies={snapshot?.supplies ?? []} loading={loading} />
      <ConsumptionChart supplies={snapshot?.supplies ?? []} loading={loading} />
    </div>
    <WorkBoardHistoryChart model={modelFilter} engine={engine} />
    <div className="wb-section-head wb-independent-head">
      <div><span className="wb-eyebrow">POLICY & PRICING</span><h3>策略与费用快照</h3></div>
      <button className="secondary small" disabled={policy.loading || costs.loading} onClick={() => setRevision((value) => value + 1)}><Icon name="refresh" />刷新快照</button>
    </div>
    <div className="wb-detail-grid">
      <RoutingExplanation snapshot={policy.data} error={policy.error} loading={policy.loading} modelFilter={modelFilter} />
      <CostSnapshot snapshot={costs.data} error={costs.error} loading={costs.loading} />
    </div>
  </section>;
}

export function SpeedComparison({ supplies, loading }: { supplies: WorkBoardSupply[]; loading: boolean }) {
  const measured = useMemo(() => measuredSpeeds(supplies), [supplies]);
  const rows = measured.slice(0, 6);
  const maximum = Math.max(...rows.map((row) => row.tokensPerSecond!), 0) || 1;
  return <section className="wb-chart-panel" aria-label="供给速度对比">
    <div className="wb-panel-head"><div><h4><Icon name="requests" />供给速度对比</h4><p>账号 × 模型 · 实测速率 Top 6</p></div><span className="wb-unit">tok/s</span></div>
    {rows.length ? <ol className="wb-speed-list">
      {rows.map((row, index) => <li key={`${row.engine}:${row.accountId}:${row.model}`}>
        <div className="wb-rank-number">{String(index + 1).padStart(2, "0")}</div>
        <div className="wb-speed-item">
          <div className="wb-bar-label"><strong title={row.model}>{row.model}</strong><span><AnimatedMetricValue value={row.tokensPerSecond} /></span></div>
          <div className="wb-bar-track" role="meter" aria-label={`${row.accountName} / ${row.model} 输出速度，单位 tok/s`} aria-valuemin={0} aria-valuemax={maximum} aria-valuenow={row.tokensPerSecond!}><span className={row.engine === "magpie" ? "is-magpie" : ""} style={{ width: `${row.tokensPerSecond! / maximum * 100}%` }} /></div>
          <div className="wb-row-meta"><span title={`${row.accountName} · ${row.engine}`}>{row.accountName} <i>· {row.engine}</i></span><span>首响应 {duration(row.avgTtftMs)} <i>· 成功 {rate(row.successRate)}</i></span></div>
        </div>
      </li>)}
    </ol> : <Empty icon="requests" message={loading ? "正在读取速度证据…" : "暂无实测速度，等待引擎上报。"} />}
    <p className="wb-panel-note">{measured.length} / {supplies.length} 条供给有速度证据；缺测不按 0 排名。速率不等于当前每秒吞吐。</p>
  </section>;
}

export function ConsumptionChart({ supplies, loading }: { supplies: WorkBoardSupply[]; loading: boolean }) {
  const [group, setGroup] = useState<ConsumptionGroup>("model");
  const [metric, setMetric] = useState<ConsumptionMetric>("outputTokens");
  const all = useMemo(() => rankConsumption(consumptionRows(supplies, group), metric), [supplies, group, metric]);
  const rows = all.slice(0, 5);
  const total = all.reduce((sum, row) => sum + (row[metric] ?? 0), 0);
  const missing = all.reduce((sum, row) => sum + row.missingTokenSupplies, 0);
  const known = metric === "requests" || all.some((row) => row.outputTokens !== null);
  return <section className="wb-chart-panel" aria-label="模型与账号消耗分布">
    <div className="wb-panel-head"><div><h4><Icon name="usage" />消耗分布</h4><p>完整供给快照 · 不受请求分页影响</p></div><div className="wb-segments" role="group" aria-label="消耗分组">
      <button aria-pressed={group === "model"} onClick={() => setGroup("model")}>按模型</button><button aria-pressed={group === "account"} onClick={() => setGroup("account")}>按账号</button>
    </div></div>
    <div className="wb-consumption-total"><div><span>{metric === "outputTokens" ? "已记录输出 Token" : "供给请求数"}</span><strong><AnimatedMetricValue value={known ? total : null} compact /></strong></div><label className="wb-metric-picker"><span className="sr-only">消耗指标</span><select aria-label="消耗指标" value={metric} onChange={(event) => setMetric(event.target.value as ConsumptionMetric)}><option value="outputTokens">输出 Token</option><option value="requests">请求数</option></select></label></div>
    {rows.length ? <ol className="wb-consumption-list">
      {rows.map((row) => {
        const value = row[metric];
        const share = value !== null && total > 0 ? value / total * 100 : null;
        return <li key={row.id}>
          <div className="wb-bar-label"><strong title={`${row.name} · ${row.engines.join(" / ")}`}>{row.name}</strong><span>{count(value, true)}{metric === "outputTokens" && row.missingTokenSupplies > 0 ? <small title="存在未上报输出 Token 的供给">（部分）</small> : null}<i>{share === null ? "—" : `${share.toFixed(1)}%`}</i></span></div>
          <div className={`wb-bar-track${value === null ? " is-missing" : ""}`} role="img" aria-label={`${row.name}：${count(value)} ${metric === "outputTokens" ? "已记录输出 Token" : "次请求"}${row.missingTokenSupplies && metric === "outputTokens" ? "，包含缺测供给" : ""}`}><span style={{ width: `${share ?? 0}%` }} /></div>
        </li>;
      })}
    </ol> : <Empty icon="usage" message={loading ? "正在读取供给用量…" : "当前筛选暂无供给用量。"} />}
    <p className="wb-panel-note">Top 5 / 共 {all.length} {group === "model" ? "个模型" : "个账号"} · 占比以全部已记录值为分母。{metric === "outputTokens" ? ` ${missing} 条有请求的供给缺少 Token，不推算输入或费用。` : ""}</p>
  </section>;
}

export function RoutingExplanation({ snapshot, error, loading, modelFilter }: {
  snapshot: RoutingPolicySnapshot | null; error: string | null; loading: boolean; modelFilter: string;
}) {
  const [model, setModel] = useState("");
  const selected = modelFilter
    ? snapshot?.models.find((row) => row.model === modelFilter)
    : snapshot?.models.find((row) => row.model === model) ?? snapshot?.models[0];
  const assessments = selected?.assessments ?? [];
  const guarded = assessments.filter((row) => row.state === "degraded").length;
  return <section className="wb-chart-panel wb-route-panel" aria-label="当前路由决策解释">
    <div className="wb-panel-head"><div><h4><Icon name="gateway" />当前路由评估</h4><p>Agent2API 全局策略 · 非历史请求决策记录</p></div><span className={`wb-status${snapshot?.mode === "error" || snapshot?.lastError ? " is-warning" : ""}`}>{snapshot ? !snapshot.enabled ? "自动策略已停用" : modeNames[snapshot.mode] : loading ? "读取中" : "不可用"}</span></div>
    {error ? <p className="wb-inline-error" role="status">{snapshot ? "同步失败，保留上次快照：" : "路由快照读取失败："}{error}</p> : null}
    {snapshot?.lastError ? <p className="wb-inline-error">策略最近执行异常：{snapshot.lastError}</p> : null}
    {snapshot?.models.length ? <>
      <label className="wb-route-picker">评估模型<select aria-label="路由评估模型" value={selected?.model ?? ""} disabled={Boolean(modelFilter)} onChange={(event) => setModel(event.target.value)}>
        {!selected ? <option value="">当前筛选模型无评估</option> : null}
        {snapshot.models.map((row) => <option key={row.model} value={row.model}>{row.model}</option>)}
      </select></label>
      {selected ? <>
        <div className="wb-route-flow" aria-label="当前策略候选流程">
          <div><span>01 / 模型请求</span><strong title={selected.model}>{selected.model}</strong></div><span aria-hidden="true">→</span>
          <div><span>02 / 策略排序</span><strong>{selected.strategy === "rotate" ? "轮转分配" : "顺序优先"}</strong></div><span aria-hidden="true">→</span>
          <div><span>03 / 候选池</span><strong>{selected.providers.length} 个 Provider</strong></div>
        </div>
        {selected.preferredAccountId ? <p className="wb-preferred">手动优先：{assessments.find((row) => row.accountId === selected.preferredAccountId)?.accountName ?? selected.preferredAccountId}</p> : null}
        <div className="wb-provider-order">{selected.providers.length ? selected.providers.map((provider, index) => <span key={`${index}:${provider}`}><b>{index + 1}</b>{provider}</span>) : <span>当前没有可用候选 Provider</span>}</div>
        <div className="wb-route-counts"><span>已排除 <strong>{selected.excluded}</strong></span><span>临期 <strong>{selected.expiring}</strong></span><span>待验证 <strong>{selected.unverified ?? assessments.filter((row) => row.state === "unverified").length}</strong></span><span>性能保护 <strong>{selected.guarded ?? guarded}</strong></span></div>
        <div className="wb-assessments">
          {assessments.slice(0, 4).map((assessment) => <details key={assessment.accountId}>
            <summary><span className={`wb-assessment-state is-${assessment.state}`}>{assessment.state === "pass" ? "通过" : assessment.state === "degraded" ? "受保护" : "待验证"}</span><strong title={assessment.accountName}>{assessment.accountName}</strong><span className="wb-reason" title={assessment.reasons.join("；")}>{assessment.reasons[0] ?? "无附加评估说明"}</span></summary>
            <div className="wb-assessment-detail"><p>{assessment.reasons.join("；") || "接口未提供更多原因。"}</p><p>{assessment.samples} 个样本 · 成功率 {rate(assessment.successRate)} · 首响应 {duration(assessment.avgFirstResponseMs)} · 速度 {count(assessment.tokensPerSecond)} tok/s</p></div>
          </details>)}
          {!assessments.length ? <p className="wb-panel-note">该模型暂无账号级性能评估证据，不推断具体账号的选路原因。</p> : null}
          {assessments.length > 4 ? <details className="wb-more-assessments"><summary>其余 {assessments.length - 4} 个账号的评估原因</summary>{assessments.slice(4).map((assessment) => <p className="wb-assessment-detail" key={assessment.accountId}>{assessment.accountName} · {assessment.state === "pass" ? "通过" : assessment.state === "degraded" ? "受保护" : "待验证"}：{assessment.reasons.join("；") || "无附加评估说明"}</p>)}</details> : null}
        </div>
      </> : <Empty icon="gateway" message={`模型 ${modelFilter} 暂无当前路由评估。`} />}
    </> : <Empty icon="gateway" message={loading ? "正在读取策略评估…" : "暂无模型路由评估；不会以默认规则伪造决策。"} />}
    <p className="wb-panel-note">{snapshot?.lastRunAt ? `策略执行于 ${new Date(snapshot.lastRunAt).toLocaleString()} · ` : ""}候选排序不代表历史请求实际命中；不含 Magpie 内部选路。</p>
  </section>;
}

export function CostSnapshot({ snapshot, error, loading }: { snapshot: ModelUsageSnapshot | null; error: string | null; loading: boolean }) {
  const models = snapshot ? [...snapshot.rows].filter((row) => row.cost !== null && Number.isFinite(row.cost)).sort((a, b) => b.cost! - a.cost! || b.totalTokens - a.totalTokens).slice(0, 4) : [];
  const hasPricedCalls = snapshot && snapshot.totals.calls > snapshot.totals.unpricedCalls;
  const price = (value: number | null) => value === null || !Number.isFinite(value) ? "—" : `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
  return <section className="wb-chart-panel wb-cost-panel" aria-label="全局模型费用快照">
    <div className="wb-panel-head"><div><h4><Icon name="model" />模型费用快照</h4><p>最近 {snapshot?.windowDays ?? 7} 天 · 全局独立口径</p></div><span className="wb-unit">USD</span></div>
    {error ? <p className="wb-inline-error" role="status">{snapshot ? "同步失败，保留上次快照：" : "费用快照读取失败："}{error}</p> : null}
    <div className="wb-cost-total"><span>已计价费用</span><strong>{price(hasPricedCalls ? snapshot.totals.cost : null)}</strong><p>{snapshot ? `${count(snapshot.totals.unpricedCalls)} 次调用未计价` : loading ? "正在读取费用…" : "暂无费用快照"}</p></div>
    {models.length ? <ol className="wb-cost-list">{models.map((row) => <li key={row.model}><div><strong title={row.name}>{row.name}</strong><span>{count(row.totalTokens, true)} Token · {count(row.calls)} 次{row.unpricedCalls ? " · 部分计价" : ""}</span></div><b>{price(row.cost)}</b></li>)}</ol> : <p className="wb-panel-note">暂无已计价模型；缺少价格不代表免费。</p>}
    <p className="wb-panel-note">不随上方账号、状态、时间窗口筛选；不按账号拆账。{snapshot?.generatedAt ? `快照 ${new Date(snapshot.generatedAt).toLocaleTimeString()}。` : ""} {snapshot?.notes.join(" ")}</p>
  </section>;
}

const HISTORY_GRAINS: Array<{ id: WorkBoardHistoryGrain; label: string }> = [
  { id: "hour", label: "小时" }, { id: "day", label: "日" }, { id: "week", label: "周" },
  { id: "month", label: "月" }, { id: "year", label: "年" },
];

function localDateInput(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function historyDefaultRange(grain: WorkBoardHistoryGrain, now = new Date()): { from: string; to: string } {
  const to = new Date(now);
  const from = new Date(now);
  if (grain === "hour") {
    from.setHours(0, 0, 0, 0);
    to.setHours(0, 0, 0, 0);
  } else if (grain === "week") from.setDate(from.getDate() - 27);
  else if (grain === "month") from.setMonth(from.getMonth() - 11);
  else if (grain === "year") from.setFullYear(from.getFullYear() - 4);
  else from.setDate(from.getDate() - 29);
  return { from: localDateInput(from), to: localDateInput(to) };
}

export function WorkBoardHistoryChart({ model = "", engine = "all" }: { model?: string; engine?: "all" | "agent2api" | "magpie" }) {
  const [grain, setGrain] = useState<WorkBoardHistoryGrain>("hour");
  const defaults = historyDefaultRange(grain);
  const [from, setFrom] = useState(defaults.from);
  const [to, setTo] = useState(defaults.to);
  const [data, setData] = useState<WorkBoardHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const next = historyDefaultRange(grain);
    setFrom(next.from);
    setTo(next.to);
  }, [grain]);

  useEffect(() => {
    if (from > to) { setError("开始日期不能晚于结束日期"); setLoading(false); return; }
    let cancelled = false;
    const controller = new AbortController();
    const load = () => {
      if (cancelled) return;
      setLoading(true);
      void api.workBoardHistory({ grain, from, to, engine, model: model || undefined, signal: controller.signal })
        .then((value) => { if (!cancelled) { setData(value); setError(null); } })
        .catch((reason: unknown) => { if (!cancelled && !controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)); })
        .finally(() => { if (!cancelled) setLoading(false); });
    };
    load();
    const timer = window.setInterval(load, 30_000);
    return () => { cancelled = true; controller.abort(); window.clearInterval(timer); };
  }, [grain, from, to, model, engine]);

  const totals = data?.points.reduce((acc, row) => ({
    requests: acc.requests + row.requests,
    output: acc.output + (row.outputTokens ?? 0),
    cache: acc.cache + (row.cacheReadTokens ?? 0),
    total: acc.total + (row.totalTokens ?? 0),
  }), { requests: 0, output: 0, cache: 0, total: 0 });
  const max = Math.max(...(data?.points.map((row) => row.totalTokens ?? row.requests) ?? []), 1);
  return <section className="wb-chart-panel wb-history-panel" aria-label="历史用量趋势">
    <div className="wb-panel-head"><div><h4><Icon name="usage" />历史统计趋势</h4><p>年月 · 周 · 日 · 小时分桶；本地时间，小时视图固定显示今天 24 小时。</p></div><span className="wb-unit">{loading ? "同步中" : data?.grain ?? grain}</span></div>
    <div className="wb-history-controls">
      <label>粒度<select aria-label="历史统计粒度" value={grain} onChange={(event) => setGrain(event.target.value as WorkBoardHistoryGrain)}>{HISTORY_GRAINS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label>开始<input aria-label="历史开始日期" type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
      <label>结束<input aria-label="历史结束日期" type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label>
    </div>
    {error ? <p className="wb-inline-error" role="status">历史趋势读取失败：{error}</p> : null}
    {data?.notes.length ? <p className="wb-panel-note">{data.notes.join(" · ")}</p> : null}
    <div className="wb-history-totals">
      <span>请求 <b>{count(totals?.requests)}</b></span>
      <span>输出 <b>{count(totals?.output, true)}</b> token</span>
      <span>缓存命中 <b>{count(totals?.cache, true)}</b> token</span>
      <span>总消耗 <b>{count(totals?.total, true)}</b> token</span>
    </div>
    {data?.points.length ? <div className="wb-history-chart" role="list" aria-label={`${HISTORY_GRAINS.find((item) => item.id === grain)?.label ?? grain}用量时间序列`}>
      {data.points.map((row) => {
        const measure = row.totalTokens ?? row.requests;
        const height = measure > 0 ? Math.max(3, measure / max * 100) : 0;
        return <div className="wb-history-point" role="listitem" key={row.bucket} title={`${row.bucket} · ${row.requests} 请求 · 输出 ${count(row.outputTokens)} · 缓存 ${count(row.cacheReadTokens)} · 总消耗 ${count(row.totalTokens)}`}>
          <span style={{ height: `${height}%` }} />
          <small>{row.bucket.slice(grain === "hour" ? 11 : 5)}</small>
        </div>;
      })}
    </div> : <Empty icon="usage" message={loading ? "正在读取历史用量…" : "该时间范围内暂无记录。"} />}
    <p className="wb-panel-note">按请求统计历史；输入/输出/缓存/总 Token 只累加有上游 usage 实测的行，缺测不按零推算。{data?.generatedAt ? ` 更新于 ${new Date(data.generatedAt).toLocaleTimeString()}。` : ""}</p>
  </section>;
}

export function AnimatedMetricValue({ value, compact = false, kind }: { value: number | null; compact?: boolean; kind?: "count" | "duration" | "rate" }) {
  const reducedMotion = useReducedMotion();
  const display = useTweenNumber(value, reducedMotion);
  const formatted = kind === "duration" ? duration(display) : kind === "rate" ? rate(display) : count(display, compact);
  return <span className={!reducedMotion && display !== null && display !== value ? "wb-value-tween" : undefined}>{formatted}</span>;
}

export function LiveRequestPulse({ snapshot, loading, streamState = "fallback" }: { snapshot: WorkBoardSnapshot | null; loading: boolean; streamState?: "connecting" | "live" | "fallback" }) {
  const active = (snapshot?.requests.items ?? []).some((request) => request.state === "active");
  const now = useTicker(active, 50);
  const rows = useMemo(() => [...(snapshot?.requests.items ?? [])].sort((a, b) => Number(b.state === "active") - Number(a.state === "active") || b.ts - a.ts).slice(0, 5), [snapshot?.requests.items]);
  return <section className="wb-live-pulse" aria-label="最近请求动态">
    <div className="wb-live-head">
      <div><h4><span className={`wb-live-dot${active ? " is-active" : ""}`} aria-hidden="true" />活动请求</h4><span>{snapshot?.summary.active ?? 0} 个进行中</span></div>
      <span className="wb-live-frequency">{snapshot ? `${streamState === "live" ? "实时流已连接" : streamState === "connecting" ? "实时流连接中" : "30 秒校准模式"} · ${new Date(snapshot.generatedAt).toLocaleTimeString()}` : "等待数据"}</span>
    </div>
    {rows.length ? <ol className="wb-live-list" aria-live="off">
      {rows.map((request) => <li key={`${request.source}:${request.id}`} className={`is-${request.state}`}>
        <span className="wb-live-state">{request.state === "active" ? "进行中" : request.state === "success" ? "已完成" : request.state === "error" ? "失败" : "未知"}</span>
        <span className="wb-live-model" title={request.model}>{request.model}</span>
        <span className="wb-live-account" title={request.accountName ?? undefined}>{request.accountName ?? request.accountId ?? "未归属"}</span>
        <span className="wb-live-time">{request.state === "active" ? `已用时 ${duration(Math.max(0, now - request.ts))}（本地计时）` : `${duration(request.ms)} · 实测耗时`}</span>
        <span className="wb-live-tokens">{request.tokensPerSecond === null ? "缺测" : `${count(request.tokensPerSecond)} tok/s`}</span>
      </li>)}
    </ol> : <p className="wb-live-empty">{loading ? "正在读取请求动态…" : "当前筛选暂无请求；新的完成记录到达后，指标会平滑跳动。"}</p>}
  </section>;
}

function Empty({ icon, message }: { icon: IconName; message: string }) {
  return <div className="wb-chart-empty"><Icon name={icon} /><p>{message}</p></div>;
}
