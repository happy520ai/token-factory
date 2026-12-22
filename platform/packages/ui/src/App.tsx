import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Agent2ApiPlugins from "./Agent2ApiPlugins.js";
import ArenaPanel from "./ArenaPanel.js";
import AStudioOnboardPage, { ASTUDIO_ONBOARD_PATH } from "./AStudioOnboardPage.js";
import Benefits from "./Benefits.js";
import CCodePanel from "./CCodePanel.js";
import GushPanel from "./GushPanel.js";
import PhanthyPanel from "./PhanthyPanel.js";
import PhanthyCliPanel from "./PhanthyCliPanel.js";
import PhanthyGuiPanel from "./PhanthyGuiPanel.js";
import GrowthPanel from "./GrowthPanel.js";
import ImageGenPanel from "./ImageGenPanel.js";
import OnboardingPanel from "./OnboardingPanel.js";
import WebLoginPanel from "./WebLoginPanel.js";
import SmsLoginPanel from "./SmsLoginPanel.js";
import CheckinSchedulePanel from "./CheckinSchedulePanel.js";
import CheckinRecordsPanel from "./CheckinRecordsPanel.js";
import GatewayDebugPanel from "./GatewayDebugPanel.js";
import ModelMappingsPanel from "./ModelMappingsPanel.js";
import PairingPanel, { PairingFlow } from "./PairingPanel.js";
import MagpieConfig from "./MagpieConfig.js";
import Overview from "./Overview.js";
import Icon from "./Icon.js";
import MeshPanel from "./MeshPanel.js";
import WorkBoardPanel from "./WorkBoardPanel.js";
import AccountModelsPanel from "./AccountModelsPanel.js";
import ModelPoolsPanel from "./ModelPoolsPanel.js";
import { subscribeVisibleRefresh } from "./visible-refresh.js";
import { rememberRecentPage } from "./console-navigation.js";
import ConsoleNavigation from "./ConsoleNavigation.js";
import "./console-navigation.css";
import GatewayPanel from "./GatewayPanel.js";
import CustomProvidersPanel from "./CustomProvidersPanel.js";
import SnowAccountsPanel from "./SnowAccountsPanel.js";
import VoiceProvidersPanel from "./VoiceProvidersPanel.js";
import BiviaPanel from "./BiviaPanel.js";
import QuworkManagedPanel from "./QuworkManagedPanel.js";
import ToolCatalogPanel from "./ToolCatalogPanel.js";
import LeakCheckPanel from "./LeakCheckPanel.js";
import FreeLeakCheckPanel from "./FreeLeakCheckPanel.js";
import {
  api,
  type AccountRecord,
  type Agent2ApiProvider,
  type CheckinAccount,
  type CheckinCenter,
  type ModelUsageSnapshot,
  type QuotaRecord,
  type StatusResponse,
  type UsageChangeItem,
} from "./api.js";

type Page = "overview" | "engines" | "accounts" | "workboard" | "mesh" | "benefits" | "image" | "arena" | "tools" | "ccode" | "gush" | "phanthy" | "phanthy-cli" | "phanthy-gui" | "leakcheck" | "gateway" | "model-pools" | "config" | "usage" | "settings";

const PAGES: Array<{ id: Page; label: string; hint: string }> = [
  { id: "overview", label: "总览", hint: "两个引擎与统一网关的实时状态" },
  { id: "engines", label: "引擎", hint: "启动、停止、日志与原生面板" },
  { id: "accounts", label: "账号", hint: "账号池操作、额度与供应商" },
  { id: "workboard", label: "工作看板", hint: "账号供给、请求速度与手动接入网关" },
  { id: "mesh", label: "调度网", hint: "模型×账号矩阵、健康台账与半自动调度" },
  { id: "benefits", label: "福利", hint: "免费额度监控与接入缺口" },
  { id: "image", label: "生图", hint: "池内可生图模型：一键出图并落盘" },
  { id: "arena", label: "Arena", hint: "独立双路评估面板：手动授权副作用" },
  { id: "tools", label: "AI 工具目录", hint: "按用途发现免费层级与本地 AI 工具" },
  { id: "ccode", label: "CCode 终端", hint: "官方 CLI 托管终端：受控 PTY、会话管理与托管账号连接" },
  { id: "gush", label: "Gush 托管", hint: "直接托管 Gush app-server，统一模型调用与任务会话" },
  { id: "phanthy", label: "Phanthy ACP", hint: "官方 Phanthy Code ACP 托管：隔离工作区、会话调用与审批" },
  { id: "phanthy-cli", label: "Phanthy PCL 终端", hint: "通过官方 PCL 登录态启动 Phanthy Code 原生 CLI 终端" },
  { id: "phanthy-gui", label: "Phanthy GUI 桥接", hint: "通过官方 PhanthyWork 本地 sidecar 转发会话协议" },
  { id: "leakcheck", label: "泄漏自查", hint: "默认仅查本地库；免费在线查询需单独授权，查询不留历史，未命中不代表安全" },
  { id: "config", label: "配置", hint: "语音密钥池、Agent2API 插件与 Magpie 配置" },
  { id: "gateway", label: "网关", hint: "客户端 Token、模型路由与模型目录" },
  { id: "model-pools", label: "号池模型", hint: "按号池勾选模型、更新上游清单并热加载到 ZCode coding-hub 列表" },
  { id: "usage", label: "用量", hint: "两侧用量归一化后的日报" },
  { id: "settings", label: "设置", hint: "调试日志、模型别名与运行路径" },
];

const NAV_GROUPS: Array<{ label: string; pages: Page[] }> = [
  { label: "监控", pages: ["overview", "usage", "workboard"] },
  { label: "网关", pages: ["gateway", "model-pools", "mesh"] },
  { label: "资源", pages: ["accounts", "engines", "benefits"] },
  { label: "工具", pages: ["tools", "ccode", "gush", "phanthy-cli", "phanthy-gui", "phanthy", "leakcheck", "image", "arena"] },
  { label: "系统", pages: ["config", "settings"] },
];

export default function App() {
  const isAStudioOnboard = window.location.pathname.replace(/\/$/, "") === ASTUDIO_ONBOARD_PATH;
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [page, setPage] = useState<Page>(() => {
    const id = window.location.hash.slice(1).split("?")[0];
    return PAGES.find((item) => item.id === id)?.id ?? "overview";
  });
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [recentPages, setRecentPages] = useState<Page[]>(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem("coding-hub.recent-pages") ?? "[]") as unknown;
      return Array.isArray(saved) ? saved.filter((id): id is Page => PAGES.some((item) => item.id === id)).slice(0, 4) : [];
    } catch {
      return [];
    }
  });
  const [commandOpen, setCommandOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null);
  const [catalogRefreshNonce, setCatalogRefreshNonce] = useState(0);
  const refreshInFlight = useRef(false);

  // 仅刷新控制面状态（api.status）：不碰上游、不重载应用；在途去重防并发。
  // 手动刷新时额外通知网关页重读模型目录，避免目录卡片停留旧快照。
  const refresh = useCallback(async (reloadCatalog = false) => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      const next = await api.status();
      setStatus(next);
      setError(null);
      setLastRefreshedAt(Date.now());
      if (reloadCatalog) setCatalogRefreshNonce((value) => value + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  }, []);

  // 快捷键仅认证后监听；未登录页面上按 Ctrl K 不应弹出控制台。
  useEffect(() => {
    if (!authenticated || isAStudioOnboard) return;
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen(true);
      }
      if (event.key === "Escape") { setCommandOpen(false); setMobileNavOpen(false); }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [authenticated, isAStudioOnboard]);

  useEffect(() => {
    api
      .session()
      .then((session) => {
        setAuthenticated(session.authenticated);
        if (session.authenticated && !isAStudioOnboard) void refresh();
      })
      .catch(() => setAuthenticated(false));
  }, [isAStudioOnboard, refresh]);

  // 轮询复用 subscribeVisibleRefresh：页面隐藏时暂停，refresh 自带在途去重；
  // refresh 内部已把失败写进 error 状态（页面顶部告警可见），不吞错。
  useEffect(() => {
    if (!authenticated || isAStudioOnboard) return;
    return subscribeVisibleRefresh(() => refresh(), { intervalMs: 5_000 });
  }, [authenticated, isAStudioOnboard, refresh]);

  const navigateTo = (next: Page) => {
    // MRU 只由 hashchange effect 写，避免同一跳转双写。
    setPage(next);
    setCommandOpen(false);
    setMobileNavOpen(false);
    window.location.hash = next;
    document.getElementById("main-content")?.scrollTo({ top: 0, behavior: "smooth" });
  };

  useEffect(() => {
    const syncPage = () => {
      const id = window.location.hash.slice(1).split("?")[0];
      const next = PAGES.find((item) => item.id === id)?.id ?? "overview";
      setPage(next);
      setRecentPages((current) => {
        const updated = rememberRecentPage(current, next);
        try {
          window.localStorage.setItem("coding-hub.recent-pages", JSON.stringify(updated));
        } catch {
          // Recent navigation is an enhancement; storage restrictions must not block navigation.
        }
        return updated;
      });
      setMobileNavOpen(false);
    };
    window.addEventListener("hashchange", syncPage);
    return () => window.removeEventListener("hashchange", syncPage);
  }, []);

  if (authenticated === null) return <div className="center muted">正在连接控制面…</div>;
  if (!authenticated) return <Login onLoggedIn={() => setAuthenticated(true)} />;
  if (isAStudioOnboard) return <AStudioOnboardPage />;

  return (
    <div className={`shell${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
      <aside className="sidebar" id="console-sidebar" aria-label="控制台导航">
        <div className="sidebar-brand-row">
          <a className="brand" href="#overview" onClick={(event) => { event.preventDefault(); navigateTo("overview"); }} aria-label="Coding Hub 总览">
            <span className="brand-mark" aria-hidden="true"><svg viewBox="0 0 28 28" fill="none"><path d="M15.8 3.8 7 15h5l-.8 9.2L21 12h-5l-.2-8.2Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/><circle cx="14" cy="14" r="12" stroke="currentColor" strokeOpacity=".38"/></svg></span>
            <span className="brand-copy"><strong>Coding Hub</strong><small>CONTROL PLANE</small></span>
            <span className="brand-chevron" aria-hidden="true">⌄</span>
          </a>
          <button className="sidebar-toggle" type="button" onClick={() => setSidebarCollapsed((value) => !value)} aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"} title={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}>
            <span aria-hidden="true">{sidebarCollapsed ? "›" : "‹"}</span>
          </button>
        </div>
        <div className="workspace-label">工作区 <span>LOCAL</span></div>
        <nav className="nav-groups" aria-label="主导航">
          {NAV_GROUPS.map((group) => (
            <div className="nav-group" key={group.label}>
              <div className="nav-group-label">{group.label}</div>
              {group.pages.map((pageId) => {
                const item = PAGES.find((candidate) => candidate.id === pageId);
                if (!item) return null;
                return (
                  <button
                    key={item.id}
                    className={page === item.id ? "nav active" : "nav"}
                    aria-current={page === item.id ? "page" : undefined}
                    onClick={() => navigateTo(item.id)}
                    title={item.hint}
                  >
                    <span className="nav-icon"><Icon name={item.id} /></span>
                    <span className="nav-label">{item.label}</span>
                    {page === item.id ? <span className="nav-current" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className={`dot ${status?.engines.every((e) => e.status === "running") ? "ok" : "warn"}`} />
          <span className="sidebar-footer-label">{status ? `${status.engines.filter((e) => e.status === "running").length}/${status.engines.length} 引擎在线` : "连接中"}</span>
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

      <main className="main" id="main-content">
        <header className="topbar">
          <ConsoleNavigation
            pages={PAGES}
            groups={NAV_GROUPS}
            page={page}
            recentPages={recentPages}
            mobileNavOpen={mobileNavOpen}
            onOpenMobileNav={() => setMobileNavOpen(true)}
            onCloseMobileNav={() => setMobileNavOpen(false)}
            commandOpen={commandOpen}
            onCloseCommand={() => setCommandOpen(false)}
            onNavigate={navigateTo}
            onRefreshStatus={() => void refresh(true)}
            refreshing={refreshing}
          />
          <div className="page-title">
            <div className="breadcrumb"><span>控制台</span><span aria-hidden="true">/</span><span>{PAGES.find((item) => item.id === page)?.label}</span></div>
            <h1>{PAGES.find((item) => item.id === page)?.label}</h1>
            <p className="topbar-hint">{PAGES.find((item) => item.id === page)?.hint}</p>
          </div>
          <div className="top-actions">
            <button className="command-trigger secondary" onClick={() => setCommandOpen(true)} aria-label="打开快速跳转">
              <span className="command-icon">⌕</span><span>快速跳转</span><kbd>Ctrl K</kbd>
            </button>
            <span className="sync-label">
              <span className={`sync-indicator${error ? " is-error" : status ? " is-online" : ""}${refreshing ? " is-refreshing" : ""}`} aria-hidden="true" />
              {refreshing ? "刷新中" : error ? "同步失败" : status ? "实时同步" : "连接中"}
              {lastRefreshedAt ? <small className="sync-time">更新于 {new Date(lastRefreshedAt).toLocaleTimeString()}</small> : null}
            </span>
            <button
              className="secondary refresh-button"
              onClick={() => void refresh()}
              disabled={refreshing}
              aria-label={refreshing ? "刷新中" : "刷新状态"}
            >
              <Icon name="refresh" /><span>{refreshing ? "刷新中" : "刷新"}</span>
            </button>
          </div>
        </header>
        {error ? <div className="notice error-text" role="alert">状态同步失败，当前保留上次数据：{error}</div> : null}

        {page === "arena" ? <ArenaPanel /> : null}
        {page === "tools" ? <ToolCatalogPanel /> : null}
        {page === "model-pools" ? <ModelPoolsPanel /> : null}
        {page === "ccode" ? <CCodePanel /> : null}
        {page === "gush" ? <GushPanel /> : null}
        {page === "phanthy-cli" ? <PhanthyCliPanel /> : null}
        {page === "phanthy-gui" ? <PhanthyGuiPanel /> : null}
        {page === "phanthy" ? <PhanthyPanel /> : null}
        {page === "leakcheck" ? <LeakCheckPage /> : null}

        {status ? (
          <>
            {page === "overview" ? <Overview status={status} onNavigate={navigateTo} /> : null}
            {page === "engines" ? <Engines status={status} onChanged={refresh} /> : null}
            {page === "accounts" ? <Accounts /> : null}
            {page === "workboard" ? <WorkBoardPanel /> : null}
            {page === "mesh" ? <MeshPanel /> : null}
            {page === "benefits" ? <Benefits /> : null}
            {page === "image" ? <ImageGenPanel /> : null}
            {page === "config" ? <ConfigPage /> : null}
            {page === "gateway" ? <GatewayPanel status={status} onChanged={refresh} catalogRefreshNonce={catalogRefreshNonce} /> : null}
            {page === "usage" ? <Usage /> : null}
            {page === "settings" ? <SettingsPage status={status} /> : null}
          </>
        ) : page !== "tools" && page !== "arena" && page !== "model-pools" && page !== "leakcheck" && page !== "ccode" && page !== "gush" && page !== "phanthy-cli" && page !== "phanthy-gui" ? (
          <div className="muted">加载中…</div>
        ) : null}
      </main>
    </div>
  );
}


function LeakCheckPage() {
  const [mode, setMode] = useState<"local" | "online">("local");

  return (
    <>
      <div className="panel">
        <div className="row" role="group" aria-label="查询模式">
          <button type="button" className={mode === "local" ? "" : "secondary"} aria-pressed={mode === "local"} onClick={() => setMode("local")}>
            本地库查询
          </button>
          <button type="button" className={mode === "online" ? "" : "secondary"} aria-pressed={mode === "online"} onClick={() => setMode("online")}>
            免费在线查询
          </button>
        </div>
        <p className="muted small">两种模式相互独立。切换会清除当前输入、授权与结果；在线模式不会自动发起查询。</p>
      </div>
      {mode === "local" ? <LeakCheckPanel /> : <FreeLeakCheckPanel />}
    </>
  );
}

function Login({ onLoggedIn }: { onLoggedIn: () => void }) {
  const desktopShared = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("desktop") === "1";
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);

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
    <div className="login-shell">
      <section className="login-intro" aria-label="Coding Hub 介绍">
        <div className="login-orbit orbit-one" />
        <div className="login-orbit orbit-two" />
        <div className="login-intro-content">
          <div className="login-kicker">LOCAL AI CONTROL PLANE</div>
          <h1>把复杂的模型资源，<em>变成清晰的工作流。</em></h1>
          <p>统一管理引擎、账号、路由与工具。所有数据留在本机，打开即掌控。</p>
          {desktopShared ? <p className="desktop-shared-hint">桌面版已连接到 Web 版数据。请使用 Web 版管理员 Token 登录；桌面版不会另建账号或数据副本。</p> : null}
          <div className="login-trust-row"><span><i className="status-pip is-good" />本机运行</span><span><i className="status-pip is-blue" />多引擎接入</span><span><i className="status-pip is-violet" />统一网关</span></div>
        </div>
        <div className="login-signal" aria-hidden="true"><span>ENGINE STATUS</span><strong>READY TO WORK</strong><i><b /><b /><b /><b /><b /><b /><b /><b /></i></div>
      </section>
      <form className="login-card" onSubmit={submit}>
        <div className="login-card-head">
          <span className="brand-mark" aria-hidden="true">CH</span>
          <div><strong>欢迎回来</strong><small>进入你的本地控制台</small></div>
        </div>
        <label>
          管理员 Token
          <input type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="cp_admin_…" autoFocus />
        </label>
        <div className="login-help"><span className="help-icon">i</span><p>{desktopShared ? <>桌面版正在复用 Web 版数据，请使用 Web 版的管理员 Token；不要使用桌面 AppData 目录里的旧 Token。</> : <>首次启动后，Token 保存在 <code>data/admin-token.txt</code>。也可通过环境变量 <code>PLATFORM_ADMIN_TOKEN</code> 指定。</>}</p></div>
        {error ? <p className="error-text login-error" role="alert">{error}</p> : null}
        <button type="submit" disabled={busy || !token.trim()}>{busy ? "登录中…" : "进入控制台"}<span aria-hidden="true">→</span></button>
        <button
          type="button"
          className="secondary"
          onClick={() => setScanning((value) => !value)}
        >
          {scanning ? "改用 Token 登录" : "用手机扫码登录"}
        </button>
        {scanning ? <PairingFlow compact onApproved={onLoggedIn} /> : null}
        <div className="login-card-foot"><span>端到端本地会话</span><span className="secure-label"><i className="status-pip is-good" />SECURE</span></div>
      </form>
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
  const [modelAccount, setModelAccount] = useState<{ engine: string; id: string } | null>(null);
  const [quotas, setQuotas] = useState<QuotaRecord[]>([]);
  const [quotaAt, setQuotaAt] = useState<number | null>(null);
  const [checkin, setCheckin] = useState<CheckinCenter | null>(null);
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
  const [webLogin, setWebLogin] = useState<{ providerId: string; label: string } | null>(null);
  const [smsLogin, setSmsLogin] = useState(false);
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
    // checkin-center is engine-aggregated and free; an older engine without it
    // shouldn't blank the accounts/quotas snapshot, so its failure is ignored.
    const [accountData, quotaData, checkinData] = await Promise.all([
      api.accounts(),
      api.quotas(),
      api.checkinCenter().catch(() => null),
    ]);
    setAccounts(accountData.accounts);
    setQuotas([...(quotaData.magpie?.items ?? []), ...(quotaData.agent2api?.items ?? [])]);
    const stamps = [quotaData.magpie?.updatedAt, quotaData.agent2api?.updatedAt].filter(
      (value): value is number => Boolean(value),
    );
    setQuotaAt(stamps.length ? Math.max(...stamps) : null);
    if (checkinData) setCheckin(checkinData);
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
    const timer = setInterval(() => {
      void load().catch(() => {
        /* keep the last good snapshot; polling errors shouldn't flash */
      });
    }, 30_000);
    return () => clearInterval(timer);
  }, [load]);

  const checkinMap = useMemo(() => {
    const map = new Map<string, CheckinAccount>();
    for (const group of checkin?.daily.providers ?? []) {
      for (const account of group.accounts) map.set(account.id, account);
    }
    return map;
  }, [checkin]);

  // Out-of-scope accounts are mostly "没有签到链路" noise; aggregate by reason
  // so one line explains them instead of listing every provider.
  const outOfScopeText = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of checkin?.daily.outOfScope ?? []) {
      counts.set(item.reason, (counts.get(item.reason) ?? 0) + item.count);
    }
    const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    if (!total) return null;
    const reasons = [...counts.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 3)
      .map(([reason, count]) => `${reason} ${count}`)
      .join("、");
    const hidden = counts.size > 3 ? " 等" : "";
    return `共 ${total} 个（${reasons}${hidden}）`;
  }, [checkin]);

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
      "账号已提交给 Agent2API；如需登录授权，可使用本页“网页授权注册”。",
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
      const started = await api.onboardStart(provider);
      setOauthUrl(null);
      if (started.mode === "browser") { setWebLogin({ providerId: provider, label: started.label }); return; }
      if (started.mode === "sms") { setSmsLogin(true); return; }
      if (started.mode === "token") { setNotice(`${started.label} 使用令牌接入，请填写上方插件凭据字段；不需要打开授权窗口。`); return; }
      const url = started.authUrl;
      if (!url || !started.state) {
        setError("该 Provider 未返回完整授权信息，请稍后重试");
        return;
      }
      const state = started.state;
      setOauthUrl(url);
      setOauthStatus(started.instructions || "已发起授权，请在浏览器里完成登录…");
      const deadline = Date.now() + 10 * 60 * 1000;
      oauthTimer.current = setInterval(async () => {
        try {
          const status = await api.onboardStatus(state);
          if (status.pending) {
            if (Date.now() > deadline) {
              stopOAuthPolling();
              setOauthStatus("授权超时，请重新发起");
            }
            return;
          }
          stopOAuthPolling();
          if (status.accountId) {
            setOauthStatus(`注册成功：${status.accountId}`);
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
      <AccountModelsPanel focusAccount={modelAccount} />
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
          onClick={() => void act("quwork-import", () => api.onboardQuworkImport(), quworkImportMessage)}
        >
          导入当前 QuWork 账号
        </button>
        <button
          className="secondary"
          disabled={busy !== null}
          onClick={() => void runAllGrowth()}
        >
          {busy === "growth-all" ? "做任务中…" : "全部任务（WorkBuddy）"}
        </button>
        <span className="muted small">签到/刷新余额会触发真实上游请求；授权按 Provider 使用网页隔离窗口、设备授权链接或短信验证。</span>
        <span className="muted small">
          QuWork：可导入客户端当前账号；需要访问令牌自动续期时，请在下方「账号托管」中手动验证登录。模型令牌失效仍需重新验证。
        </span>
      </div>

      <QuworkManagedPanel onChanged={load} />
      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {checkin ? (
        <>
          <div className="row wrap">
            <span
              className={`badge ${
                checkin.daily.todayEligible > 0 && checkin.daily.todayDone >= checkin.daily.todayEligible
                  ? "running"
                  : "starting"
              }`}
            >
              今日已签 {checkin.daily.todayDone}/{checkin.daily.todayEligible}
            </span>
            {checkin.daily.providers.map((group) => (
              <span key={group.id} className="muted small">
                {group.label} {group.doneCount}/{group.totalCount}
              </span>
            ))}
          </div>
          {outOfScopeText ? <p className="muted small">不在签到范围：{outOfScopeText}</p> : null}
        </>
      ) : null}

      <CheckinSchedulePanel />
      <CheckinRecordsPanel />

      {showCreate ? (
        <form className="panel" onSubmit={(event) => void createAccount(event)}>
          <div className="panel-head">
            <div>
              <h3>新增 Agent2API 账号</h3>
              <p className="muted small">
                支持登录的 Provider 可直接使用下方“网页授权注册”；只有手动接入时才需要填写该插件的凭据字段。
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
              按 Provider 实际能力选择：豆包工作使用网页隔离窗口，Loomy 使用短信；其余使用设备授权链接或令牌。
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

      {webLogin ? <WebLoginPanel providerId={webLogin.providerId} label={webLogin.label} onClose={() => setWebLogin(null)} onComplete={load} /> : null}
      {smsLogin ? <SmsLoginPanel onClose={() => setSmsLogin(false)} onComplete={load} /> : null}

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
                  <td>
                    <div className="small">
                      {item.windows.length ? item.windows.map((window) => quotaText(window)).join(" · ") : "—"}
                      {item.balance ? ` · ${item.balance}` : ""}
                    </div>
                    <div className="muted small">
                      {item.updatedAt ? `查询于 ${new Date(item.updatedAt).toLocaleTimeString()}` : "尚未查询"}
                    </div>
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
              <th>今日签到</th>
              <th>摘要</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((item) => {
              const key = `${item.engine}:${item.engineId}`;
              const isAgent = item.engine === "agent2api";
              const checkinAccount = isAgent ? checkinMap.get(item.engineId) : undefined;
              return (
                <tr key={key}>
                  <td>{item.engine}</td>
                  <td>{item.provider}</td>
                  <td>
                    <div>{item.name}</div>
                    <button className="link small" onClick={() => {
                      setModelAccount({ engine: item.engine, id: item.engineId });
                      document.getElementById("account-models-panel")?.scrollIntoView({ block: "start" });
                    }}>管理对应模型</button>
                  </td>
                  <td>
                    <span className={`badge ${item.enabled ? "running" : "stopped"}`}>{item.enabled ? "enabled" : "disabled"}</span>
                  </td>
                  <td>
                    {checkinAccount ? (
                      <span
                        className={`badge ${checkinAccount.checkedInToday ? "running" : "stopped"}`}
                        title={`${checkinAccount.name} · 上次签到 ${
                          checkinAccount.checkinAt ? new Date(checkinAccount.checkinAt).toLocaleString() : "从未"
                        } · 连签 ${checkinAccount.streakDays ?? 0} 天`}
                      >
                        {checkinAccount.checkedInToday ? "已签" : "未签"}
                      </span>
                    ) : (
                      <span className="muted small">—</span>
                    )}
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
                <td colSpan={7} className="muted">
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
    skipped?: number;
    failedCount?: number;
    failed?: string[] | number | Array<{ error?: string }>;
    credit?: number;
    results?: Array<{
      name?: string;
      error?: string | null;
      claim?: { points?: number } | null;
    }>;
  };
  const label = who ? `「${who}」` : "";
  const rows = Array.isArray(data.results) ? data.results : [];
  const listedFailures = rows.filter((row) => Boolean(row?.error));
  const failed =
    data.failedCount ??
    (typeof data.failed === "number"
      ? data.failed
      : Array.isArray(data.failed)
        ? data.failed.length
        : listedFailures.length);
  if (!data.total && !failed && rows.length === 0) return `${label}没有可签到账号。`;

  const total = data.total ?? rows.length;
  const succeeded = data.succeeded ?? Math.max(0, total - failed);
  const points =
    typeof data.credit === "number"
      ? data.credit
      : rows.reduce((sum, row) => sum + (row?.claim?.points ?? 0), 0);

  const parts = [`成功 ${succeeded}/${total}`];
  if (points > 0) parts.push(`获得 ${points} 积分`);
  if (data.skipped) parts.push(`跳过 ${data.skipped}`);
  if (failed > 0) {
    const failureItems = Array.isArray(data.failed)
      ? data.failed.filter((item): item is { error?: string } => typeof item === "object" && item !== null)
      : [];
    const listed = failureItems[0]?.error;
    const first = listed ?? listedFailures[0]?.error ?? "未知原因";
    parts.push(`失败 ${failed}（${first}）`);
  }
  return `签到${label}完成：${parts.join(" · ")}。`;
}

function refreshMessage(result: unknown, who?: string): string {
  const data = result as {
    results?: Array<{ error?: string }>;
    changes?: UsageChangeItem[];
  };
  const label = who ? `「${who}」` : "";
  // The backend appends a before→after diff when it can read the snapshot.
  const changes = Array.isArray(data.changes) ? data.changes : [];
  if (changes.length) {
    const moved = changes.filter((change) => change.changed);
    if (!moved.length) return `刷新${label}余额完成：数值无变化。`;
    const detail = moved
      .slice(0, 3)
      .map((change) => `${change.name} ${change.before}→${change.after}`)
      .join("；");
    const more = moved.length > 3 ? ` 等 ${moved.length} 个` : "";
    const quiet = changes.length - moved.length;
    const suffix = quiet ? `；${quiet} 个无变化` : "";
    return `刷新${label}余额完成：${detail}${more}${suffix}。`;
  }
  const errors = (data.results ?? []).filter((item) => item?.error);
  if (errors.length > 0) {
    return `刷新${label}余额完成，${errors.length} 个失败：${errors[0]?.error ?? ""}`;
  }
  return `刷新${label}余额完成。`;
}

function quworkImportMessage(result: unknown): string {
  const data = result as {
    created?: boolean;
    accountCreated?: boolean;
    tokenSynced?: boolean;
    alias?: string;
  };
  const alias = data.alias ? `（${data.alias}）` : "";
  if (data.created || data.accountCreated) return `已新增 QuWork 账号${alias}并同步令牌。`;
  if (data.tokenSynced) return `QuWork 账号已存在，令牌已同步更新${alias}。`;
  return `QuWork 账号已同步${alias}。`;
}

/**
 * 「用量」页：窗口选择 + 汇总 + 每模型排行 + 按天对照。
 *
 * 两个引擎的窗口能力不一样（Magpie 只认今日 / 7 天 / 30 天 / 全部），所以
 * 后端会把实际用的窗口写回 `windowDays`，这里原样展示，不假装是任意天数。
 */
function Usage() {
  const [days, setDays] = useState(7);
  const [snapshot, setSnapshot] = useState<ModelUsageSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "totalTokens", desc: true });
  const [query, setQuery] = useState("");
  const [hideIdle, setHideIdle] = useState(true);

  const load = useCallback(
    async (force = false) => {
      setBusy(true);
      try {
        setSnapshot(await api.usageModels(days, force));
        setError(null);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [days],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = (snapshot?.rows ?? []).filter((row) => {
      if (hideIdle && row.totalTokens === 0) return false;
      if (!needle) return true;
      return row.name.toLowerCase().includes(needle) || row.model.toLowerCase().includes(needle);
    });
    const direction = sort.desc ? -1 : 1;
    return [...filtered].sort((left, right) => {
      const l = left[sort.key];
      const r = right[sort.key];
      if (typeof l === "number" && typeof r === "number") return (l - r) * direction;
      return String(l ?? "").localeCompare(String(r ?? "")) * direction;
    });
  }, [snapshot, query, sort, hideIdle]);

  const idleCount = useMemo(
    () => (snapshot?.rows ?? []).filter((row) => row.totalTokens === 0).length,
    [snapshot],
  );

  const toggleSort = (key: SortKey): void => {
    setSort((current) => (current.key === key ? { key, desc: !current.desc } : { key, desc: true }));
  };

  const totals = snapshot?.totals;

  return (
    <section className="stack">
      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>模型消耗</h3>
            <p className="muted small">
              {snapshot
                ? `窗口 ${snapshot.windowDays} 天 · 生成于 ${new Date(snapshot.generatedAt).toLocaleTimeString()} · ${snapshot.totals.models} 个模型`
                : "读取中…"}
            </p>
          </div>
          <div className="row">
            <select value={days} onChange={(event) => setDays(Number(event.target.value))}>
              {USAGE_WINDOWS.map((window) => (
                <option key={window.days} value={window.days}>
                  {window.label}
                </option>
              ))}
            </select>
            <button className="secondary small" disabled={busy} onClick={() => void load(true)}>
              {busy ? "刷新中…" : "刷新"}
            </button>
          </div>
        </div>

        {error ? <p className="error-text">{error}</p> : null}
        {snapshot?.notes.length ? (
          <div className="notice small">
            {snapshot.notes.map((note) => (
              <div key={note}>⚠ {note}</div>
            ))}
          </div>
        ) : null}

        {totals ? (
          <div className="cards compact" style={{ marginTop: 12 }}>
            <div>
              <div className="muted small">总 Token</div>
              <div className="metric small">{formatTokens(totals.totalTokens)}</div>
            </div>
            <div>
              <div className="muted small">调用</div>
              <div className="metric small">{totals.calls.toLocaleString()}</div>
            </div>
            <div>
              <div className="muted small">失败</div>
              <div className="metric small">{totals.errors.toLocaleString()}</div>
            </div>
            <div>
              <div className="muted small">输入 / 输出</div>
              <div className="metric small">
                {formatTokens(totals.inputTokens + totals.cacheReadTokens)} / {formatTokens(totals.outputTokens)}
              </div>
            </div>
            <div>
              <div className="muted small">缓存命中率</div>
              <div className="metric small">
                {formatPercent(
                  totals.inputTokens + totals.cacheReadTokens > 0
                    ? totals.cacheReadTokens / (totals.inputTokens + totals.cacheReadTokens)
                    : 0,
                )}
              </div>
            </div>
            <div>
              <div className="muted small">费用（USD）</div>
              <div className="metric small">${totals.cost.toFixed(4)}</div>
            </div>
          </div>
        ) : null}

        <form className="row" style={{ marginTop: 12 }}>
          <input
            placeholder="按模型名筛选"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            style={{ minWidth: 240 }}
          />
          <label className="checkline">
            <input
              type="checkbox"
              checked={hideIdle}
              onChange={(event) => setHideIdle(event.target.checked)}
            />
            隐藏零 token（{idleCount}）
          </label>
          <span className="muted small">{rows.length} 行</span>
        </form>
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>模型</th>
              <th>引擎</th>
              <SortHeader label="调用" active={sort} sortKey="calls" onSort={toggleSort} />
              <SortHeader label="失败" active={sort} sortKey="errors" onSort={toggleSort} />
              <SortHeader label="输入" active={sort} sortKey="inputTokens" onSort={toggleSort} />
              <SortHeader label="缓存读" active={sort} sortKey="cacheReadTokens" onSort={toggleSort} />
              <SortHeader label="输出" active={sort} sortKey="outputTokens" onSort={toggleSort} />
              <SortHeader label="合计" active={sort} sortKey="totalTokens" onSort={toggleSort} />
              <SortHeader label="占比" active={sort} sortKey="share" onSort={toggleSort} />
              <SortHeader label="缓存率" active={sort} sortKey="cacheRate" onSort={toggleSort} />
              <th>费用</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.model}>
                <td>
                  <div className="mono">{row.name}</div>
                  {row.provider ? <div className="muted small">{row.provider}</div> : null}
                </td>
                <td>
                  <div className="row" style={{ gap: 4 }}>
                    {row.engines.map((engine) => (
                      <span key={engine} className={`badge ${engine === "magpie" ? "media" : "running"}`}>
                        {engine}
                      </span>
                    ))}
                  </div>
                </td>
                <td className="right">{row.calls.toLocaleString()}</td>
                <td className="right">{row.errors > 0 ? row.errors.toLocaleString() : "—"}</td>
                <td className="right">{formatTokens(row.inputTokens)}</td>
                <td className="right">{row.cacheReadTokens > 0 ? formatTokens(row.cacheReadTokens) : "—"}</td>
                <td className="right">{formatTokens(row.outputTokens)}</td>
                <td className="right">{formatTokens(row.totalTokens)}</td>
                <td className="right">{formatPercent(row.share)}</td>
                <td className="right">{row.cacheReadTokens + row.inputTokens > 0 ? formatPercent(row.cacheRate) : "—"}</td>
                <td className="right">
                  {row.cost == null ? "—" : `$${row.cost.toFixed(4)}`}
                  {row.unpricedCalls > 0 ? <span className="muted small"> ({row.unpricedCalls} 未定价)</span> : null}
                </td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={11} className="muted">
                  {busy ? "读取中…" : "该窗口内没有调用记录。"}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="panel">
        <h3>按天对照</h3>
        <p className="muted small">
          引擎级日汇总（Magpie 不按模型拆分每日数据）。Agent2API 的日总量来自引擎报表，缓存读来自同一批请求记录。
        </p>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>日期</th>
              <th>Magpie 请求</th>
              <th>Magpie Token</th>
              <th>Agent2API 请求</th>
              <th>Agent2API Token</th>
              <th>Agent2API 缓存读</th>
            </tr>
          </thead>
          <tbody>
            {(snapshot?.daily ?? []).map((row) => (
              <tr key={row.date}>
                <td>{row.date}</td>
                <td className="right">{row.magpie?.requests ?? "—"}</td>
                <td className="right">{row.magpie ? formatTokens(row.magpie.tokens) : "—"}</td>
                <td className="right">{row.agent2api?.requests ?? "—"}</td>
                <td className="right">{row.agent2api ? formatTokens(row.agent2api.tokens) : "—"}</td>
                <td className="right">
                  {row.agent2api?.cacheHitTokens ? formatTokens(row.agent2api.cacheHitTokens) : "—"}
                </td>
              </tr>
            ))}
            {(snapshot?.daily.length ?? 0) === 0 ? (
              <tr>
                <td colSpan={6} className="muted">
                  暂无日报数据。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const USAGE_WINDOWS: Array<{ days: number; label: string }> = [
  { days: 1, label: "今日" },
  { days: 7, label: "最近 7 天" },
  { days: 30, label: "最近 30 天" },
  { days: 365, label: "全部" },
];

type SortKey = "calls" | "errors" | "inputTokens" | "cacheReadTokens" | "outputTokens" | "totalTokens" | "share" | "cacheRate";

function SortHeader({
  label,
  sortKey,
  active,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  active: { key: SortKey; desc: boolean };
  onSort: (key: SortKey) => void;
}) {
  const isActive = active.key === sortKey;
  return (
    <th>
      <button className="link" style={{ color: "inherit" }} onClick={() => onSort(sortKey)}>
        {label}
        {isActive ? (active.desc ? " ↓" : " ↑") : ""}
      </button>
    </th>
  );
}

/** Token counts span 6 orders of magnitude here, so keep them compact. */
function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0%";
  if (value < 0.001) return "<0.1%";
  return `${(value * 100).toFixed(1)}%`;
}

function ConfigPage() {
  return (
    <section className="stack">
      <BiviaPanel />
      <VoiceProvidersPanel />
      <SnowAccountsPanel />
      <CustomProvidersPanel />
      <Agent2ApiPlugins />
      <MagpieConfig />
    </section>
  );
}

function SettingsPage({ status }: { status: StatusResponse }) {
  return (
    <section className="stack">
      <PairingPanel />
      <GatewayDebugPanel />
      <ModelMappingsPanel />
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
