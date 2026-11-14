import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Agent2ApiPlugins from "./Agent2ApiPlugins.js";
import Benefits from "./Benefits.js";
import GrowthPanel from "./GrowthPanel.js";
import OnboardingPanel from "./OnboardingPanel.js";
import CheckinSchedulePanel from "./CheckinSchedulePanel.js";
import GatewayDebugPanel from "./GatewayDebugPanel.js";
import MagpieConfig from "./MagpieConfig.js";
import RoutingPolicyPanel from "./RoutingPolicyPanel.js";
import {
  api,
  type AccountRecord,
  type Agent2ApiProvider,
  type EngineStatus,
  type QuotaRecord,
  type RouteRecord,
  type StatusResponse,
  type UsageDay,
} from "./api.js";

type Page = "overview" | "engines" | "accounts" | "benefits" | "gateway" | "config" | "usage" | "settings";

const PAGES: Array<{ id: Page; label: string; hint: string }> = [
  { id: "overview", label: "总览", hint: "两个引擎与统一网关的实时状态" },
  { id: "engines", label: "引擎", hint: "启动、停止、日志与原生面板" },
  { id: "accounts", label: "账号", hint: "账号池操作、额度与供应商" },
  { id: "benefits", label: "福利", hint: "免费额度监控与接入缺口" },
  { id: "config", label: "配置", hint: "Agent2API 插件与 Magpie 配置" },
  { id: "gateway", label: "网关", hint: "客户端 Token、模型路由与模型目录" },
  { id: "usage", label: "用量", hint: "两侧用量归一化后的日报" },
  { id: "settings", label: "设置", hint: "调试日志与运行路径" },
];

export default function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [page, setPage] = useState<Page>("overview");
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const next = await api.status();
    setStatus(next);
    setError(null);
  }, []);

  useEffect(() => {
    api
      .session()
      .then((session) => {
        setAuthenticated(session.authenticated);
        if (session.authenticated) void refresh().catch((e: Error) => setError(e.message));
      })
      .catch(() => setAuthenticated(false));
  }, [refresh]);

  useEffect(() => {
    if (!authenticated) return;
    const timer = setInterval(() => void refresh().catch((e: Error) => setError(e.message)), 5000);
    return () => clearInterval(timer);
  }, [authenticated, refresh]);

  if (authenticated === null) return <div className="center muted">正在连接控制面…</div>;
  if (!authenticated) return <Login onLoggedIn={() => setAuthenticated(true)} />;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">CH</span>
          <div>
            <strong>Coding Hub</strong>
            <small>统一管理控制台</small>
          </div>
        </div>
        <nav>
          {PAGES.map((item) => (
            <button
              key={item.id}
              className={page === item.id ? "nav active" : "nav"}
              onClick={() => setPage(item.id)}
            >
              <span>{item.label}</span>
              <small>{item.hint}</small>
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className={`dot ${status?.engines.every((e) => e.status === "running") ? "ok" : "warn"}`} />
          <span>{status ? `${status.engines.filter((e) => e.status === "running").length}/${status.engines.length} 引擎在线` : "连接中"}</span>
          <button
            className="link"
            onClick={() => {
              void api.logout().then(() => setAuthenticated(false));
            }}
          >
            退出
          </button>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <h1>{PAGES.find((item) => item.id === page)?.label}</h1>
            <p className="muted">{PAGES.find((item) => item.id === page)?.hint}</p>
          </div>
          <div className="top-actions">
            {error ? <span className="error-text">{error}</span> : null}
            <button className="secondary" onClick={() => void refresh()}>
              刷新
            </button>
          </div>
        </header>

        {status ? (
          <>
            {page === "overview" ? <Overview status={status} /> : null}
            {page === "engines" ? <Engines status={status} onChanged={refresh} /> : null}
            {page === "accounts" ? <Accounts /> : null}
            {page === "benefits" ? <Benefits /> : null}
            {page === "config" ? <ConfigPage /> : null}
            {page === "gateway" ? <Gateway status={status} onChanged={refresh} /> : null}
            {page === "usage" ? <Usage /> : null}
            {page === "settings" ? <SettingsPage status={status} /> : null}
          </>
        ) : (
          <div className="muted">加载中…</div>
        )}
      </main>
    </div>
  );
}

function Login({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.login(token.trim());
      onLoggedIn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <form className="login-card" onSubmit={submit}>
        <div className="brand">
          <span className="brand-mark">CH</span>
          <div>
            <strong>Coding Hub</strong>
            <small>Magpie × Agent2API 统一控制台</small>
          </div>
        </div>
        <label>
          管理员 Token
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder="cp_admin_…"
            autoFocus
          />
        </label>
        <p className="muted small">
          首次启动后，Token 保存在 <code>data/admin-token.txt</code>（也可用环境变量 <code>PLATFORM_ADMIN_TOKEN</code> 指定）。
        </p>
        {error ? <p className="error-text">{error}</p> : null}
        <button type="submit" disabled={busy || !token.trim()}>
          {busy ? "登录中…" : "进入控制台"}
        </button>
      </form>
    </div>
  );
}

function Overview({ status }: { status: StatusResponse }) {
  const m = status.summaries.magpie;
  const a = status.summaries.agent2api;
  return (
    <section className="stack">
      <div className="cards">
        {status.engines.map((engine) => (
          <EngineCard key={engine.id} engine={engine} />
        ))}
        <div className="card">
          <div className="card-title">统一网关（24h）</div>
          <div className="metric">{status.gateway.requests}</div>
          <div className="muted small">
            错误 {status.gateway.errors} · 平均 {Math.round(status.gateway.avgMs)} ms
          </div>
          <div className="muted small">
            客户端 Token {status.tokens} · 路由规则 {status.routes} · 默认引擎 {status.defaultEngine}
          </div>
        </div>
        <div className="card">
          <div className="card-title">账号台账</div>
          <div className="metric">{status.accounts.magpie + status.accounts.agent2api}</div>
          <div className="muted small">
            Agent2API 账号池 {status.accounts.agent2api} · Magpie 供应商 {status.accounts.magpie}
          </div>
        </div>
      </div>

      <div className="cards two">
        <UsageSummary title="Magpie 用量" data={m} />
        <UsageSummary title="Agent2API 用量" data={a} />
      </div>

      <div className="panel">
        <h3>端口与数据</h3>
        <dl className="kv">
          <dt>控制面</dt>
          <dd>
            {status.config.host}:{status.config.port}
          </dd>
          <dt>Magpie</dt>
          <dd>
            gateway :{status.config.ports.magpieGateway} · web :{status.config.ports.magpieWeb}
          </dd>
          <dt>Agent2API</dt>
          <dd>:{status.config.ports.agent2api}</dd>
          <dt>数据目录</dt>
          <dd>{status.config.dataDir}</dd>
          <dt>引擎目录</dt>
          <dd>{status.config.enginesDir}</dd>
        </dl>
      </div>
    </section>
  );
}

function UsageSummary({ title, data }: { title: string; data: StatusResponse["summaries"]["magpie"] }) {
  return (
    <div className="panel">
      <h3>{title}</h3>
      <div className="cards compact">
        <div>
          <div className="muted small">请求</div>
          <div className="metric small">{data?.requests ?? "—"}</div>
        </div>
        <div>
          <div className="muted small">Token</div>
          <div className="metric small">{data?.tokens ?? "—"}</div>
        </div>
        <div>
          <div className="muted small">成功率</div>
          <div className="metric small">
            {data && data.requests > 0 ? `${Math.round((data.successes / data.requests) * 100)}%` : "—"}
          </div>
        </div>
      </div>
      <p className="muted small">更新于 {data ? new Date(data.updatedAt).toLocaleTimeString() : "尚未同步"}</p>
    </div>
  );
}

function EngineCard({ engine }: { engine: EngineStatus }) {
  return (
    <div className="card">
      <div className="card-title">
        {engine.title}
        <StatusBadge status={engine.status} />
      </div>
      <div className="metric small">{engine.status}</div>
      <div className="muted small">{engine.detail || "—"}</div>
      <div className="muted small">
        PID {engine.pid ?? "—"} · 重启 {engine.restarts}
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  return <span className={`badge ${status}`}>{status}</span>;
}

function Engines({ status, onChanged }: { status: StatusResponse; onChanged: () => Promise<void> }) {
  const [links, setLinks] = useState<Record<string, string>>({});
  const [panelKeys, setPanelKeys] = useState<Record<string, string>>({});
  const [logs, setLogs] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void api.uiLinks().then((data) => {
      setLinks(data.links);
      setPanelKeys(data.keys ?? {});
    });
  }, []);

  const act = async (id: string, action: "start" | "stop" | "restart") => {
    setBusy(`${id}:${action}`);
    try {
      await api.engineAction(id, action);
      await new Promise((resolve) => setTimeout(resolve, 800));
      await onChanged();
    } finally {
      setBusy(null);
    }
  };

  const loadLogs = async (id: string) => {
    const data = await api.engineLogs(id, 250);
    setLogs((current) => ({ ...current, [id]: data.lines }));
  };

  return (
    <section className="stack">
      {status.engines.map((engine) => (
        <div className="panel" key={engine.id}>
          <div className="panel-head">
            <div>
              <h3>
                {engine.title} <StatusBadge status={engine.status} />
              </h3>
              <p className="muted small">
                PID {engine.pid ?? "—"} · 最近健康检查 {engine.lastHealth ? new Date(engine.lastHealth).toLocaleTimeString() : "—"} · {engine.detail}
              </p>
              {status.readiness[engine.id as "magpie" | "agent2api"] ? (
                <p className="error-text">未就绪：{status.readiness[engine.id as "magpie" | "agent2api"]}</p>
              ) : null}
            </div>
            <div className="row">
              <button
                className="secondary"
                disabled={busy !== null}
                onClick={() => void act(engine.id, "start")}
              >
                启动
              </button>
              <button
                className="secondary"
                disabled={busy !== null}
                onClick={() => void act(engine.id, "restart")}
              >
                重启
              </button>
              <button
                className="danger"
                disabled={busy !== null}
                onClick={() => void act(engine.id, "stop")}
              >
                停止
              </button>
              {links[engine.id] ? (
                <a className="button" href={links[engine.id]} target="_blank" rel="noreferrer">
                  打开原生面板
                </a>
              ) : null}
              {engine.id === "agent2api" && panelKeys.agent2api ? (
                <button
                  className="link"
                  onClick={() => {
                    void navigator.clipboard.writeText(panelKeys.agent2api ?? "").then(() => {
                      setNotice("Agent2API 面板 Key 已复制；首次打开面板时粘贴到密钥输入框。");
                      setTimeout(() => setNotice(null), 6000);
                    });
                  }}
                >
                  复制面板 Key
                </button>
              ) : null}
            </div>
          </div>
          <div className="row">
            <button className="link" onClick={() => void loadLogs(engine.id)}>
              查看最近日志
            </button>
          </div>
          {notice ? <p className="notice">{notice}</p> : null}
          {logs[engine.id] ? (
            <pre className="logs">{(logs[engine.id] ?? []).join("\n") || "(empty)"}</pre>
          ) : null}
        </div>
      ))}
    </section>
  );
}

function Accounts() {
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [quotas, setQuotas] = useState<QuotaRecord[]>([]);
  const [quotaAt, setQuotaAt] = useState<number | null>(null);
  const [filter, setFilter] = useState("all");
  const [providers, setProviders] = useState<Agent2ApiProvider[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [provider, setProvider] = useState("");
  const [name, setName] = useState("");
  const [fields, setFields] = useState("{}");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [oauthUrl, setOauthUrl] = useState<string | null>(null);
  const [oauthStatus, setOauthStatus] = useState<string | null>(null);
  const [growthTarget, setGrowthTarget] = useState<{ id: string; name: string } | null>(null);
  const [onboardingTarget, setOnboardingTarget] = useState<{ id: string; name: string } | null>(null);
  const oauthTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopOAuthPolling = useCallback(() => {
    if (oauthTimer.current) {
      clearInterval(oauthTimer.current);
      oauthTimer.current = null;
    }
  }, []);

  // 组件卸载时停掉授权轮询，避免泄漏定时器
  useEffect(() => stopOAuthPolling, [stopOAuthPolling]);

  const load = useCallback(async () => {
    const [accountData, quotaData] = await Promise.all([api.accounts(), api.quotas()]);
    setAccounts(accountData.accounts);
    setQuotas([...(quotaData.magpie?.items ?? []), ...(quotaData.agent2api?.items ?? [])]);
    const stamps = [quotaData.magpie?.updatedAt, quotaData.agent2api?.updatedAt].filter(
      (value): value is number => Boolean(value),
    );
    setQuotaAt(stamps.length ? Math.max(...stamps) : null);
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  const openCreate = async () => {
    setShowCreate(true);
    setError(null);
    try {
      const data = await api.agent2apiProviders();
      setProviders(data.providers);
      const first = data.providers[0];
      if (!provider && first) setProvider(first.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const act = async (
    key: string,
    task: () => Promise<unknown>,
    message: string | ((result: unknown) => string),
  ) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const result = await task();
      await new Promise((resolve) => setTimeout(resolve, 700));
      await load();
      setNotice(typeof message === "function" ? message(result) : message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const createAccount = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!provider) {
      setError("请选择 Provider");
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(fields || "{}") as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("凭据字段必须是 JSON 对象");
      parsed = value as Record<string, unknown>;
    } catch (e) {
      setError(`凭据 JSON 无效：${(e as Error).message}`);
      return;
    }
    await act(
      "create",
      () => api.createAgent2ApiAccount({ provider, name: name.trim() || undefined, fields: parsed }),
      "账号已提交给 Agent2API；如该 Provider 需要 OAuth/扫码，请在引擎页打开原生面板完成后续步骤。",
    );
    setName("");
    setFields("{}");
  };

  // 网页/设备授权注册：发起授权 → 给出链接 → 轮询到落库，全程不用手填字段
  const startOAuth = async () => {
    if (!provider) {
      setError("请先选择 Provider");
      return;
    }
    setError(null);
    setNotice(null);
    stopOAuthPolling();
    setBusy("oauth");
    try {
      const started = await api.onboardOAuth(provider);
      const url = started.authUrl || started.url;
      if (!url) {
        setError(`该 Provider 未返回授权链接：${JSON.stringify(started).slice(0, 160)}`);
        return;
      }
      setOauthUrl(url);
      setOauthStatus(started.instructions || "已发起授权，请在浏览器里完成登录…");
      const deadline = Date.now() + 10 * 60 * 1000;
      oauthTimer.current = setInterval(async () => {
        try {
          const status = await api.onboardOAuthStatus(started.state);
          if (status.pending) {
            if (Date.now() > deadline) {
              stopOAuthPolling();
              setOauthStatus("授权超时，请重新发起");
            }
            return;
          }
          stopOAuthPolling();
          if (status.session?.accountUid) {
            setOauthStatus(`注册成功：${status.session.accountUid}`);
            setOauthUrl(null);
            await load();
          } else {
            setOauthStatus(`未完成：${status.error || "未知原因"}`);
          }
        } catch (e) {
          stopOAuthPolling();
          setOauthStatus(`状态查询失败：${(e as Error).message}`);
        }
      }, 2000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** 批量做任务：逐个 WorkBuddy 账号跑「可执行且未领取」的任务，逐条留 1.5s 间隔。 */
  const runAllGrowth = async () => {
    const targets = accounts.filter((item) => item.engine === "agent2api" && item.provider === "workbuddy");
    if (!targets.length) {
      setError("没有 WorkBuddy 账号");
      return;
    }
    setBusy("growth-all");
    setError(null);
    setNotice(null);
    let done = 0;
    let skipped = 0;
    let failed = 0;
    try {
      for (const account of targets) {
        setNotice(`正在处理 ${account.name}…（${done + skipped + failed}/${targets.length}）`);
        try {
          const growth = await api.growth(account.engineId);
          const payload = (growth?.data ?? growth) as {
            tasks?: { tasks?: Array<{ code: string; status: string; supported?: boolean; unforgeable?: boolean }> };
          };
          const runnable = (payload.tasks?.tasks ?? []).filter(
            (task) => task.status !== "claimed" && task.supported && !task.unforgeable,
          );
          if (!runnable.length) {
            skipped += 1;
            continue;
          }
          for (const task of runnable) {
            try {
              await api.runGrowthTask(account.engineId, task.code, "full");
              done += 1;
            } catch {
              failed += 1;
            }
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
        } catch {
          failed += 1;
        }
      }
      setNotice(`批量任务完成：执行 ${done} 条，跳过 ${skipped} 个账号，失败 ${failed}`);
      await load();
    } finally {
      setBusy(null);
    }
  };

  const filtered = filter === "all" ? accounts : accounts.filter((item) => item.engine === filter);
  const filteredQuotas = filter === "all" ? quotas : quotas.filter((item) => item.engine === filter);
  return (
    <section className="stack">
      <div className="row">
        {["all", "agent2api", "magpie"].map((value) => (
          <button key={value} className={filter === value ? "" : "secondary"} onClick={() => setFilter(value)}>
            {value === "all" ? "全部" : value}
          </button>
        ))}
        <button className="secondary" onClick={() => void openCreate()}>
          新增 Agent2API 账号
        </button>
        <button
          className="secondary"
          disabled={busy !== null}
          onClick={() => void act("checkin-all", () => api.checkinAllAgent2Api(), checkinMessage)}
        >
          全部签到
        </button>
        <button
          className="secondary"
          disabled={busy !== null}
          onClick={() => void act("refresh-all", () => api.refreshAllAgent2ApiAccounts(), refreshMessage)}
        >
          刷新 Agent2API 余额
        </button>
        <button
          className="secondary"
          disabled={busy !== null}
          onClick={() => void act("refresh-magpie", () => api.refreshMagpieQuotas(), "已请求 Magpie 重新读取供应商额度（每张卡 30 秒节流）。")}
        >
          刷新 Magpie 额度
        </button>
        <button
          className="secondary"
          disabled={busy !== null}
          onClick={() => void runAllGrowth()}
        >
          {busy === "growth-all" ? "做任务中…" : "全部任务（WorkBuddy）"}
        </button>
        <span className="muted small">签到/刷新余额会触发真实上游请求；OAuth/扫码步骤仍跳原生面板。</span>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <CheckinSchedulePanel />

      {showCreate ? (
        <form className="panel" onSubmit={(event) => void createAccount(event)}>
          <div className="panel-head">
            <div>
              <h3>新增 Agent2API 账号</h3>
              <p className="muted small">
                选择 Provider 后填写该插件需要的凭据字段。不同 Provider 字段不同；不确定时留空 <code>{"{}"}</code> 并到原生面板添加。
              </p>
            </div>
            <button type="button" className="link" onClick={() => setShowCreate(false)}>
              收起
            </button>
          </div>
          <div className="row">
            <label className="field">
              Provider
              <select value={provider} onChange={(event) => setProvider(event.target.value)}>
                <option value="">选择 Provider…</option>
                {providers.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label} ({item.id}) · {item.count}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              名称（可选）
              <input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：主账号" />
            </label>
          </div>
          {providers.length === 0 ? (
            <p className="muted small">
              当前没有可用 Provider：Agent2API 还没安装 Provider 插件，或该插件未启用。可先到“配置”页安装插件。
            </p>
          ) : null}
          <label className="field">
            凭据字段（JSON）
            <textarea
              value={fields}
              onChange={(event) => setFields(event.target.value)}
              spellCheck={false}
              placeholder={'{"apiKey":"…","baseUrl":"…"}'}
            />
          </label>
          <p className="muted small">
            示例：自定义 Provider 使用 <code>apiKey</code>/<code>baseUrl</code>；插件 Provider 使用插件文档里的字段。
            凭据会直接提交给本机 Agent2API，不写入控制面数据库。
          </p>
          <div className="row">
            <button type="submit" disabled={busy !== null}>
              {busy === "create" ? "提交中…" : "提交账号"}
            </button>
            <button type="button" className="secondary" onClick={() => void openCreate()}>
              刷新 Provider 列表
            </button>
          </div>
          <div className="row">
            <button type="button" className="secondary" disabled={busy !== null} onClick={() => void startOAuth()}>
              {busy === "oauth" ? "发起中…" : "网页授权注册（免填字段）"}
            </button>
            <span className="muted small">
              适用于支持 OAuth/设备授权流的 Provider（Trae、Qoder、千问办公、WorkBuddy 等）：点一下 → 浏览器登录 → 自动落库。
            </span>
          </div>
          {oauthUrl ? (
            <div className="panel">
              <h4>完成授权</h4>
              <p>
                <a href={oauthUrl} target="_blank" rel="noreferrer">
                  点击打开授权页
                </a>
              </p>
              <p className="muted small">{oauthStatus}</p>
            </div>
          ) : null}
        </form>
      ) : null}

      {growthTarget ? (
        <GrowthPanel
          accountId={growthTarget.id}
          accountName={growthTarget.name}
          onClose={() => setGrowthTarget(null)}
        />
      ) : null}

      {onboardingTarget ? (
        <OnboardingPanel
          accountId={onboardingTarget.id}
          accountName={onboardingTarget.name}
          onClose={() => setOnboardingTarget(null)}
        />
      ) : null}

      <div className="panel">
        <div className="panel-head">
          <h3>额度快照（{filteredQuotas.length}）</h3>
          <span className="muted small">{quotaAt ? `更新于 ${new Date(quotaAt).toLocaleTimeString()}` : "尚未同步"}</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>引擎</th>
                <th>账号 / 供应商</th>
                <th>类型</th>
                <th>额度窗口</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {filteredQuotas.map((item) => (
                <tr key={`${item.engine}:${item.engineId}`}>
                  <td>{item.engine}</td>
                  <td>
                    <div>{item.name}</div>
                    <div className="muted small">
                      {item.provider}
                      {item.plan ? ` · ${item.plan}` : ""}
                      {item.user ? ` · ${item.user}` : ""}
                    </div>
                  </td>
                  <td>{item.kind}</td>
                  <td className="small">
                    {item.windows.length ? item.windows.map((window) => quotaText(window)).join(" · ") : "—"}
                    {item.balance ? ` · ${item.balance}` : ""}
                  </td>
                  <td className="small">
                    {item.error ? <span className="error-text">{item.error}</span> : <span className="badge running">ok</span>}
                  </td>
                </tr>
              ))}
              {filteredQuotas.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted">
                    还没有额度快照；引擎运行并且套餐账号完成一次余额查询后会出现。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>引擎</th>
              <th>供应商</th>
              <th>名称</th>
              <th>状态</th>
              <th>摘要</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((item) => {
              const key = `${item.engine}:${item.engineId}`;
              const isAgent = item.engine === "agent2api";
              return (
                <tr key={key}>
                  <td>{item.engine}</td>
                  <td>{item.provider}</td>
                  <td>{item.name}</td>
                  <td>
                    <span className={`badge ${item.enabled ? "running" : "stopped"}`}>{item.enabled ? "enabled" : "disabled"}</span>
                  </td>
                  <td className="mono small">{summary(item.payload)}</td>
                  <td className="right">
                    {isAgent ? (
                      <span className="row">
                        <button
                          className="secondary small"
                          disabled={busy !== null}
                          onClick={() =>
                            void act(
                              `${key}:checkin`,
                              () => api.checkinAgent2ApiAccount(item.engineId),
                              (result) => checkinMessage(result, item.name),
                            )
                          }
                        >
                          签到
                        </button>
                        {item.provider === "workbuddy" ? (
                          <button
                            className="secondary small"
                            onClick={() => setGrowthTarget({ id: item.engineId, name: item.name })}
                          >
                            任务
                          </button>
                        ) : null}
                        {["loomy", "raccoon", "codearts", "officeace", "zcode", "zcode-intl"].includes(
                          item.provider,
                        ) ? (
                          <button
                            className="secondary small"
                            onClick={() => setOnboardingTarget({ id: item.engineId, name: item.name })}
                          >
                            新人任务
                          </button>
                        ) : null}
                        <button
                          className="secondary small"
                          disabled={busy !== null}
                          onClick={() =>
                            void act(
                              `${key}:refresh`,
                              () => api.refreshAgent2ApiAccount(item.engineId),
                              (result) => refreshMessage(result, item.name),
                            )
                          }
                        >
                          刷新余额
                        </button>
                        <button
                          className="secondary small"
                          disabled={busy !== null}
                          onClick={() =>
                            void act(
                              `${key}:toggle`,
                              () => api.updateAgent2ApiAccount(item.engineId, { enabled: !item.enabled }),
                              `已${item.enabled ? "停用" : "启用"}：${item.name}`,
                            )
                          }
                        >
                          {item.enabled ? "停用" : "启用"}
                        </button>
                        <button
                          className="danger small"
                          disabled={busy !== null}
                          onClick={() => {
                            if (!window.confirm(`确定从 Agent2API 删除账号「${item.name}」？此操作不可撤销。`)) return;
                            void act(
                              `${key}:delete`,
                              () => api.deleteAgent2ApiAccount(item.engineId),
                              `已删除：${item.name}`,
                            );
                          }}
                        >
                          删除
                        </button>
                      </span>
                    ) : (
                      <span className="muted small">在“配置”页管理</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={6} className="muted">
                  还没有同步到账号；引擎运行后每 15 秒刷新一次，或点击上方“新增 Agent2API 账号”。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function quotaText(window: QuotaRecord["windows"][number]): string {
  if (window.unlimited) return `${window.name} 不限`;
  if (window.display) return `${window.name} ${window.display}`;
  if (window.balance !== undefined) return `${window.name} ${window.balance}${window.unit ? ` ${window.unit}` : ""}`;
  if (window.remaining !== undefined) {
    const reset = window.resetsAt ? `（${new Date(window.resetsAt).toLocaleDateString()} 重置）` : "";
    if (window.name === "可用") {
      return `可用 ${Math.round(window.remaining)}${window.unit ? ` ${window.unit}` : ""}${reset}`;
    }
    return `${window.name} 剩余 ${Math.round(window.remaining)}${window.unit ?? "%"}${reset}`;
  }
  return window.name;
}

function checkinMessage(result: unknown, who?: string): string {
  const data = result as {
    total?: number;
    succeeded?: number;
    failedCount?: number;
    failed?: Array<{ error?: string }>;
  };
  const label = who ? `「${who}」` : "";
  const failed = data.failedCount ?? data.failed?.length ?? 0;
  if (!data.total && !failed) return `${label}没有可签到账号。`;
  if (failed > 0) {
    const first = data.failed?.[0]?.error;
    return `签到${label}完成：成功 ${data.succeeded ?? 0}，失败 ${failed}${first ? `（${first}）` : ""}。`;
  }
  return `签到${label}完成：成功 ${data.succeeded ?? data.total ?? 0}。`;
}

function refreshMessage(result: unknown, who?: string): string {
  const data = result as { results?: Array<{ error?: string }> };
  const label = who ? `「${who}」` : "";
  const errors = (data.results ?? []).filter((item) => item?.error);
  if (errors.length > 0) {
    return `刷新${label}余额完成，${errors.length} 个失败：${errors[0]?.error ?? ""}`;
  }
  return `刷新${label}余额完成。`;
}

function Gateway({ status, onChanged }: { status: StatusResponse; onChanged: () => Promise<void> }) {
  const [tokens, setTokens] = useState<Array<{ id: string; name: string; kind: string; masked: string; disabled: boolean; createdAt: number }>>([]);
  const [routes, setRoutes] = useState<RouteRecord[]>([]);
  const [models, setModels] = useState<Array<{ id: string; name?: string }>>([]);
  const [name, setName] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [pattern, setPattern] = useState("pool/*");
  const [engine, setEngine] = useState("agent2api");
  const [targetModel, setTargetModel] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [tokenData, routeData, modelData] = await Promise.all([api.tokens(), api.routes(), api.models()]);
    setTokens(tokenData.tokens);
    setRoutes(routeData.routes);
    setModels(modelData.data);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const createToken = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    try {
      const data = await api.createToken(name.trim());
      setNewToken(data.token);
      setName("");
      await load();
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const addRoute = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      await api.createRoute({
        pattern: pattern.trim(),
        engine,
        targetModel: targetModel.trim() || null,
      });
      setTargetModel("");
      await load();
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const filteredModels = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle ? models.filter((model) => model.id.toLowerCase().includes(needle)) : models;
  }, [models, search]);

  return (
    <section className="stack">
      <div className="panel">
        <h3>客户端 Token</h3>
        <p className="muted small">
          客户端用 <code>Authorization: Bearer &lt;token&gt;</code> 调用 <code>http://{status.config.host}:{status.config.port}/gw/v1/*</code>。
        </p>
        <form className="row" onSubmit={createToken}>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：claude-code-办公室" />
          <button type="submit">创建 Token</button>
        </form>
        {newToken ? (
          <div className="notice">
            <div>新 Token 只显示这一次，请立即保存：</div>
            <code className="secret">{newToken}</code>
            <button className="link" onClick={() => void navigator.clipboard.writeText(newToken)}>
              复制
            </button>
          </div>
        ) : null}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>类型</th>
                <th>创建时间</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tokens.map((token) => (
                <tr key={token.id}>
                  <td>{token.name}</td>
                  <td>{token.kind}</td>
                  <td>{new Date(token.createdAt).toLocaleString()}</td>
                  <td>{token.disabled ? "已停用" : "可用"}</td>
                  <td className="right">
                    {token.kind !== "admin" ? (
                      <>
                        <button
                          className="secondary small"
                          onClick={() => void api.patchToken(token.id, !token.disabled).then(load)}
                        >
                          {token.disabled ? "启用" : "停用"}
                        </button>
                        <button className="danger small" onClick={() => void api.deleteToken(token.id).then(load)}>
                          删除
                        </button>
                      </>
                    ) : (
                      <span className="muted small">管理员凭证</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <RoutingPolicyPanel />

      <div className="panel">
        <h3>模型路由</h3>
        <p className="muted small">
          默认引擎 <strong>{status.defaultEngine}</strong>。规则按优先级匹配，支持 <code>pool/*</code>、<code>magpie/*</code> 或精确模型名。
          前缀约定：<code>pool/</code> 强制 Agent2API，<code>magpie/</code> 强制 Magpie。
        </p>
        <form className="row wrap" onSubmit={addRoute}>
          <input value={pattern} onChange={(event) => setPattern(event.target.value)} placeholder="模型模式，例如 pool/*" />
          <select value={engine} onChange={(event) => setEngine(event.target.value)}>
            <option value="agent2api">Agent2API</option>
            <option value="magpie">Magpie</option>
          </select>
          <input value={targetModel} onChange={(event) => setTargetModel(event.target.value)} placeholder="目标模型（可空）" />
          <button type="submit">添加规则</button>
          <button
            type="button"
            className="secondary"
            onClick={() => void api.setDefaultEngine(engine).then(load)}
          >
            设为默认
          </button>
        </form>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>模式</th>
                <th>引擎</th>
                <th>目标模型</th>
                <th>优先级</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {routes.map((route) => (
                <tr key={route.id}>
                  <td className="mono">{route.pattern}</td>
                  <td>{route.engine}</td>
                  <td className="mono">{route.targetModel ?? "—"}</td>
                  <td>{route.priority}</td>
                  <td className="right">
                    <button className="danger small" onClick={() => void api.deleteRoute(route.id).then(load)}>
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <h3>模型目录（{models.length}）</h3>
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="筛选模型…" />
        </div>
        <div className="model-grid">
          {filteredModels.slice(0, 300).map((model) => (
            <div className="model" key={model.id}>
              <span className="mono">{model.id}</span>
              {model.name ? <small className="muted">{model.name}</small> : null}
            </div>
          ))}
        </div>
        {filteredModels.length === 0 ? <p className="muted">模型目录为空：引擎运行后会从两侧合并。</p> : null}
      </div>
      {error ? <p className="error-text">{error}</p> : null}
    </section>
  );
}

function Usage() {
  const [daily, setDaily] = useState<UsageDay[]>([]);
  useEffect(() => {
    void api.usage().then((data) => setDaily(data.daily));
  }, []);
  const grouped = useMemo(() => {
    const map = new Map<string, { date: string; magpie: UsageDay | null; agent2api: UsageDay | null }>();
    for (const row of daily) {
      const entry = map.get(row.date) ?? { date: row.date, magpie: null, agent2api: null };
      if (row.engine === "magpie") entry.magpie = row;
      if (row.engine === "agent2api") entry.agent2api = row;
      map.set(row.date, entry);
    }
    return [...map.values()].sort((a, b) => b.date.localeCompare(a.date));
  }, [daily]);

  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>日期</th>
            <th>Magpie 请求</th>
            <th>Magpie Token</th>
            <th>Agent2API 请求</th>
            <th>Agent2API Token</th>
          </tr>
        </thead>
        <tbody>
          {grouped.map((row) => (
            <tr key={row.date}>
              <td>{row.date}</td>
              <td>{row.magpie?.requests ?? "—"}</td>
              <td>{row.magpie?.tokens ?? "—"}</td>
              <td>{row.agent2api?.requests ?? "—"}</td>
              <td>{row.agent2api?.tokens ?? "—"}</td>
            </tr>
          ))}
          {grouped.length === 0 ? (
            <tr>
              <td colSpan={5} className="muted">
                暂无日报数据。
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

function ConfigPage() {
  return (
    <section className="stack">
      <Agent2ApiPlugins />
      <MagpieConfig />
    </section>
  );
}

function SettingsPage({ status }: { status: StatusResponse }) {
  return (
    <section className="stack">
      <GatewayDebugPanel />
      <div className="panel">
        <h3>运行路径</h3>
        <dl className="kv">
          <dt>数据目录</dt>
          <dd className="mono">{status.config.dataDir}</dd>
          <dt>引擎目录</dt>
          <dd className="mono">{status.config.enginesDir}</dd>
          <dt>管理员 Token</dt>
          <dd className="mono">{status.config.adminTokenPath}</dd>
          <dt>控制面</dt>
          <dd>
            {status.config.host}:{status.config.port}
          </dd>
        </dl>
        <p className="muted small">
          备份时停止服务后复制整个数据目录；主密钥在数据目录的 <code>master.key</code>，与数据库一起备份，不要只备份其中一项。
        </p>
      </div>
    </section>
  );
}

function summary(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["plan", "edition", "priority", "expiresAt", "billing", "host"]) {
    const value = payload[key];
    if (value !== undefined && value !== null && value !== "") parts.push(`${key}=${String(value)}`);
  }
  if (parts.length === 0) return "—";
  return parts.join(" · ");
}
