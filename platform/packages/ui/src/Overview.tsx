import RecommendationsPanel from "./RecommendationsPanel.js";
import Icon from "./Icon.js";
import OverviewUsage from "./OverviewUsage.js";
import type { EngineStatus, StatusResponse } from "./api.js";

type OverviewPage = "gateway" | "accounts" | "engines" | "usage";

const numberFormat = new Intl.NumberFormat("zh-CN");
const count = (value: number): string => numberFormat.format(value);

export function gatewayMetrics(gateway: StatusResponse["gateway"]) {
  const hasRequests = Number.isFinite(gateway.requests) && gateway.requests > 0;
  const validCounts = hasRequests && Number.isFinite(gateway.errors) && gateway.errors >= 0 && gateway.errors <= gateway.requests;
  const successes = validCounts ? gateway.requests - gateway.errors : 0;
  return {
    successes,
    successRate: validCounts ? (successes / gateway.requests) * 100 : null,
    avgMs: hasRequests && Number.isFinite(gateway.avgMs) && gateway.avgMs >= 0 ? Math.round(gateway.avgMs) : null,
  };
}

export default function Overview({ status, onNavigate }: { status: StatusResponse; onNavigate: (page: OverviewPage) => void }) {
  const metrics = gatewayMetrics(status.gateway);
  const rate = metrics.successRate === null ? "—" : `${metrics.successRate.toFixed(1)}%`;
  const running = status.engines.filter((engine) => engine.status === "running").length;
  const accounts = status.accounts.magpie + status.accounts.agent2api;

  return (
    <section className="overview stack" aria-label="网关运行总览">
      <div className="overview-heading">
        <div>
          <div className="eyebrow">GATEWAY OVERVIEW</div>
          <h2>每一次调用，尽在掌握。</h2>
          <p className="muted">从统一入口到模型引擎，一处查看调用表现与资源状态。</p>
        </div>
        <span className="window-label"><Icon name="clock" />网关统计 · 最近 24 小时</span>
      </div>

      <div className="overview-metrics">
        <div className="overview-stat">
          <div className="stat-label"><span className="stat-name"><Icon name="requests" />网关请求</span><span>24h</span></div>
          <div className="stat-value">{count(status.gateway.requests)}<small>次</small></div>
          <div className="stat-foot">统一入口接收的调用</div>
        </div>
        <div className="overview-stat">
          <div className="stat-label"><span className="stat-name"><Icon name="success" />请求成功率</span><span>24h</span></div>
          <div className={`stat-value ${metrics.successRate !== null && status.gateway.errors === 0 ? "stat-positive" : ""}`}>{rate}</div>
          <div className="stat-foot">{status.gateway.requests > 0 ? `${count(status.gateway.errors)} 次错误 · HTTP ≥ 400` : "暂无请求，等待首个调用"}</div>
        </div>
        <div className="overview-stat">
          <div className="stat-label"><span className="stat-name"><Icon name="clock" />平均请求耗时</span><span>24h</span></div>
          <div className="stat-value">{metrics.avgMs === null ? "—" : count(metrics.avgMs)}<small>ms</small></div>
          <div className="stat-foot">已记录请求的总耗时，非首字延迟</div>
        </div>
        <div className="overview-stat">
          <div className="stat-label"><span className="stat-name"><Icon name="accounts" />资源账号</span><span>当前</span></div>
          <div className="stat-value">{count(accounts)}<small>个</small></div>
          <button className="overview-link stat-foot" onClick={() => onNavigate("accounts")}>管理账号与供应商 <span aria-hidden="true">↗</span></button>
        </div>
      </div>

      <div className="overview-primary">
        <div className="panel request-panel">
          <div className="panel-head">
            <div><h3 className="icon-title"><Icon name="success" />请求结果</h3><p className="muted small">统一网关 · 最近 24 小时</p></div>
            <span className="subtle-label">HTTP 状态统计</span>
          </div>
          <div className="request-distribution">
            <div className="request-ring" role="img" aria-label={`最近24小时请求成功率：${metrics.successRate === null ? "暂无数据" : rate}`}>
              <svg viewBox="0 0 160 160" aria-hidden="true" focusable="false">
                <circle className="ring-track" cx="80" cy="80" r="64" pathLength="100" />
                {metrics.successRate !== null ? (
                  <>
                    <circle className="ring-errors" cx="80" cy="80" r="64" pathLength="100" />
                    <circle className="ring-success" cx="80" cy="80" r="64" pathLength="100" strokeDasharray={`${metrics.successRate} ${100 - metrics.successRate}`} />
                  </>
                ) : null}
              </svg>
              <div className="ring-value"><strong>{rate}</strong><span>请求成功率</span></div>
            </div>
            <dl className="request-legend">
              <div><dt><i className="legend-dot success" />非错误请求</dt><dd>{metrics.successRate === null ? "—" : count(metrics.successes)}</dd></div>
              <div><dt><i className="legend-dot error" />错误请求</dt><dd>{count(status.gateway.errors)}</dd></div>
              <div><dt><i className="legend-dot total" />请求总量</dt><dd>{count(status.gateway.requests)}</dd></div>
            </dl>
          </div>
          <div className="panel-foot">
            <span className="muted small">{status.gateway.requests > 0 ? "按 HTTP 状态区分；不代表模型输出质量。" : "尚无调用记录，图表将在有请求后显示。"}</span>
            <button className="overview-link" onClick={() => onNavigate("usage")}>查看用量 <span aria-hidden="true">→</span></button>
          </div>
        </div>

        <div className="panel route-panel">
          <div className="panel-head">
            <div><h3 className="icon-title"><Icon name="gateway" />网关链路</h3><p className="muted small">当前配置拓扑 · 非实时追踪</p></div>
            <button className="overview-link" onClick={() => onNavigate("gateway")}>管理 <span aria-hidden="true">↗</span></button>
          </div>
          <div className="gateway-flow" aria-label="客户端通过统一网关按路由规则选择引擎">
            <div className="flow-node"><span className="flow-icon"><Icon name="client" /></span><div><strong>客户端</strong><small>{count(status.tokens)} 个已配置 Token</small></div></div>
            <div className="flow-connector" aria-hidden="true" />
            <div className="flow-node flow-gateway"><span className="flow-icon"><Icon name="gateway" /></span><div><strong>Coding Hub Gateway</strong><small>{count(status.routes)} 条已配置路由规则</small></div></div>
            <div className="flow-connector" aria-hidden="true" />
            <div className="flow-engines">
              {status.engines.map((engine) => <div className="flow-engine" key={engine.id}><span className={`health-dot ${engine.status === "running" ? "is-running" : "is-unavailable"}`} aria-hidden="true" /><span>{engine.title}</span><span className="muted small">{engine.status}</span></div>)}
              {status.engines.length === 0 ? <span className="muted small">尚无引擎状态</span> : null}
            </div>
          </div>
          <div className="panel-foot"><span className="muted small">默认引擎</span><code>{status.defaultEngine}</code></div>
        </div>
      </div>

      <div className="overview-section-head"><div><h3>引擎与资源</h3><p className="muted small">进程状态与引擎独立用量快照</p></div><button className="overview-link" onClick={() => onNavigate("engines")}>管理引擎 <span aria-hidden="true">→</span></button></div>
      <div className="overview-engines">
        {status.engines.map((engine) => (
          <EngineOverview key={engine.id} engine={engine} data={status.summaries[engine.id as keyof StatusResponse["summaries"]] ?? null} readiness={status.readiness[engine.id as keyof StatusResponse["readiness"]] ?? null} />
        ))}
        {status.engines.length === 0 ? <div className="panel muted">尚未获取引擎状态。可前往引擎页检查。</div> : null}
      </div>

      <OverviewUsage onOpenUsage={() => onNavigate("usage")} />

      <RecommendationsPanel />

      <details className="panel overview-runtime">
        <summary>运行环境 <span className="muted small">{running}/{status.engines.length} 引擎运行中 · 端口与本地路径</span></summary>
        <dl className="kv">
          <dt>控制面</dt><dd>{status.config.host}:{status.config.port}</dd>
          <dt>Magpie</dt><dd>gateway :{status.config.ports.magpieGateway} · web :{status.config.ports.magpieWeb}</dd>
          <dt>Agent2API</dt><dd>:{status.config.ports.agent2api}</dd>
          <dt>数据目录</dt><dd>{status.config.dataDir}</dd>
          <dt>引擎目录</dt><dd>{status.config.enginesDir}</dd>
        </dl>
      </details>
      <p className="overview-note muted small">网关指标为最近 24 小时；引擎用量为各引擎独立快照，统计窗口可能不同，不作合计。</p>
    </section>
  );
}

function EngineOverview({ engine, data, readiness }: { engine: EngineStatus; data: StatusResponse["summaries"]["magpie"]; readiness: string | null }) {
  const running = engine.status === "running";
  return (
    <div className="panel engine-overview">
      <div className="panel-head">
        <div className="engine-identity"><span className={`engine-monogram ${engine.id === "magpie" ? "is-magpie" : "is-agent"}`} aria-hidden="true">{engine.id === "magpie" ? "M" : "A"}</span><div><h3>{engine.title}</h3><span className="muted small">{engine.id === "magpie" ? "Agent 接线引擎" : "账号池与额度引擎"}</span></div></div>
        <span className={`engine-status ${running ? "is-running" : "is-unavailable"}`}><span className={`health-dot ${running ? "is-running" : "is-unavailable"}`} aria-hidden="true" />{engine.status}</span>
      </div>
      <p className="engine-detail muted small">{engine.detail || "暂无运行详情"}</p>
      <div className="engine-stats">
        <div><span>请求</span><strong>{data ? count(data.requests) : "—"}</strong></div>
        <div><span>Token</span><strong>{data ? count(data.tokens) : "—"}</strong></div>
        <div><span>成功率</span><strong>{data && data.requests > 0 ? `${((data.successes / data.requests) * 100).toFixed(1)}%` : "—"}</strong></div>
      </div>
      {readiness ? <p className="notice small">{readiness}</p> : null}
      {engine.lastError ? <p className="error-text small engine-last-error">{engine.lastError}</p> : null}
      <div className="engine-meta muted small"><span>PID {engine.pid ?? "—"} · 重启 {engine.restarts}</span><span>{data ? `快照 ${new Date(data.updatedAt).toLocaleTimeString()}` : "用量尚未同步"}</span></div>
    </div>
  );
}
