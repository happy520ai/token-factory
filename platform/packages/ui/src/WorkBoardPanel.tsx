import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type WorkBoardCatalog,
  type WorkBoardCatalogAccount,
  type WorkBoardEngine,
  type WorkBoardRequest,
  type WorkBoardSnapshot,
  type WorkBoardStatusFilter,
  type WorkBoardSupply,
  type WorkBoardWindow,
} from "./api.js";
import { LatestRequestGate } from "./latest-request.js";
import WorkBoardAccounts from "./WorkBoardAccounts.js";
import WorkBoardCockpit, { WorkBoardMetrics } from "./WorkBoardCockpit.js";
import { useWorkBoardLiveStream } from "./workboard-live-stream.js";
import "./workboard-cockpit.css";

const WINDOWS: Array<{ hours: WorkBoardWindow; label: string }> = [
  { hours: "today", label: "今天（本地日）" },
  { hours: 1, label: "1 小时" },
  { hours: 24, label: "24 小时" },
  { hours: 168, label: "7 天" },
];

const ENGINES: Array<{ id: "all" | WorkBoardEngine; label: string }> = [
  { id: "all", label: "全部引擎" },
  { id: "agent2api", label: "agent2api" },
  { id: "magpie", label: "magpie" },
];

const STATUS_FILTERS: Array<{ id: WorkBoardStatusFilter; label: string }> = [
  { id: "all", label: "全部结果" },
  { id: "success", label: "成功" },
  { id: "error", label: "失败" },
  { id: "active", label: "进行中" },
];

const STATE_LABEL: Record<string, string> = {
  active: "进行中",
  success: "成功",
  error: "失败",
  unknown: "未知",
};

const STATE_CLASS: Record<string, string> = {
  active: "starting",
  success: "running",
  error: "failed",
  unknown: "stopped",
};

const REFRESH_MS = 30_000;
const PAGE_SIZES = [20, 50, 100];

function fmtClock(ts: number | null | undefined): string {
  if (!ts) return "—";
  return new Date(ts).toLocaleString();
}

function fmtAgo(ts: number | null | undefined): string {
  if (!ts) return "—";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtSpeed(tps: number | null | undefined): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps)) return "—";
  return `${tps.toFixed(1)} tok/s`;
}

function fmtCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return value.toLocaleString();
}

/** 供给关系的健康状态展示：优先用 blocked / enabled 覆盖引擎 state。 */
function supplyState(row: WorkBoardSupply): { label: string; cls: string } {
  if (!row.enabled) return { label: "已禁用", cls: "stopped" };
  if (row.blocked) return { label: "不可承接", cls: "failed" };
  const state = row.state || "unknown";
  const map: Record<string, { label: string; cls: string }> = {
    ok: { label: "正常", cls: "running" },
    expiring: { label: "临期", cls: "starting" },
    idle: { label: "闲置", cls: "stopped" },
    empty: { label: "无额度", cls: "failed" },
    degraded: { label: "凭证异常", cls: "failed" },
    throttled: { label: "容量受限", cls: "starting" },
    disabled: { label: "已禁用", cls: "stopped" },
    unknown: { label: "未知", cls: "stopped" },
  };
  return map[state] ?? { label: state, cls: "stopped" };
}

export default function WorkBoardPanel() {
  const [snapshot, setSnapshot] = useState<WorkBoardSnapshot | null>(null);
  const [resultKey, setResultKey] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<WorkBoardCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);

  // 看板筛选（服务端过滤）
  const [hours, setHours] = useState<WorkBoardWindow>("today");
  const [engine, setEngine] = useState<"all" | WorkBoardEngine>("all");
  const [accountId, setAccountId] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [status, setStatus] = useState<WorkBoardStatusFilter>("all");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(20);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [accountRevision, setAccountRevision] = useState(0);

  // 手动添加网关模型
  const [gwEngine, setGwEngine] = useState<WorkBoardEngine | "">("");
  const [gwAccount, setGwAccount] = useState("");
  const [gwModel, setGwModel] = useState("");
  const [gwAlias, setGwAlias] = useState("");
  const [gwBusy, setGwBusy] = useState(false);
  const [gwError, setGwError] = useState<string | null>(null);
  const [gwResult, setGwResult] = useState<{
    gatewayModel: string;
    scope: "account" | "provider";
    created: boolean;
    message: string;
    notes: string[];
  } | null>(null);
  const [prefillNote, setPrefillNote] = useState<string | null>(null);

  const mounted = useRef(true);
  const hasSnapshot = useRef(false);
  const submitGuard = useRef(false);

  // 构造稳定的 queryKey：A→B→A 三个筛选互为不同 key，保证每次切换都发起新请求。
  const queryKey = useMemo(
    () =>
      JSON.stringify({
        hours,
        engine,
        accountId,
        model: modelFilter,
        status,
        limit: pageSize,
        offset: page * pageSize,
        accountRevision,
      }),
    [hours, engine, accountId, modelFilter, status, page, pageSize, accountRevision],
  );

  // 最新请求参数 ref：确保「刷新」和保存后重载取的是当前筛选，而不是闭包旧值。
  const queryRef = useRef(queryKey);
  queryRef.current = queryKey;

  // 闸门只创建一次；回调全部走稳定 ref，避免闭包过期。
  const gateRef = useRef<LatestRequestGate<WorkBoardSnapshot> | null>(null);
  if (gateRef.current === null) {
    gateRef.current = new LatestRequestGate<WorkBoardSnapshot>({
      onSuccess: (value, key) => {
        if (!mounted.current) return;
        setSnapshot(value);
        hasSnapshot.current = true;
        setResultKey(key);
        setError(null);
        setErrorKey(null);
        setUpdatedAt(Date.now());
      },
      onError: (err, key) => {
        if (!mounted.current) return;
        setError((err as Error).message);
        setErrorKey(key);
      },
      onLoading: (busy) => {
        if (!mounted.current) return;
        setLoading(busy && !hasSnapshot.current);
        // 新请求开始即清掉上一次的错误，避免旧异常留在界面上冒充当前结果。
        if (busy) {
          setError(null);
          setErrorKey(null);
        }
      },
    });
  }
  const gate = gateRef.current;

  const load = useCallback(
    (overrideKey?: string) => {
      // 始终取最新筛选；同 key 已有请求时闸门直接复用，不重叠。
      const key = overrideKey ?? queryRef.current;
      const params = JSON.parse(key) as {
        hours: WorkBoardWindow;
        engine: "all" | WorkBoardEngine;
        accountId: string;
        model: string;
        status: WorkBoardStatusFilter;
        limit: number;
        offset: number;
      };
      return gate.run(key, (signal) =>
        api.workBoard({
          hours: params.hours,
          engine: params.engine,
          accountId: params.accountId || undefined,
          model: params.model || undefined,
          status: params.status,
          limit: params.limit,
          offset: params.offset,
          signal,
        }),
      );
    },
    [gate],
  );

  // load 的 ref：保存成功后调用，保证用的是最新筛选而非提交时的闭包。
  const loadRef = useRef(load);
  loadRef.current = load;
  const refreshAfterLiveFinish = useCallback(() => {
    window.setTimeout(() => void loadRef.current(), 250);
  }, []);
  const streamState = useWorkBoardLiveStream(
    setSnapshot,
    { engine, model: modelFilter, accountId, status },
    autoRefresh,
    refreshAfterLiveFinish,
  );

  const catalogGateRef = useRef<LatestRequestGate<WorkBoardCatalog> | null>(null);
  if (catalogGateRef.current === null) {
    catalogGateRef.current = new LatestRequestGate<WorkBoardCatalog>({
      onSuccess: (value) => {
        if (mounted.current) setCatalog(value);
      },
      onError: (err) => {
        if (mounted.current) setGwError(`账号目录读取失败：${(err as Error).message}`);
      },
      onLoading: () => undefined,
    });
  }
  const catalogGate = catalogGateRef.current;
  const loadCatalog = useCallback(
    (refresh = false) => catalogGate.run(refresh ? `catalog:${Date.now()}` : "catalog", (signal) => api.workBoardCatalog(signal, refresh)),
    [catalogGate],
  );

  const onAccountsChanged = async (deletedId?: string) => {
    // 账号变更后清掉旧目录，防止已删除账号仍出现在网关目标中。
    setCatalog(null);
    setGwAccount("");
    setGwModel("");
    setGwResult(null);
    const params = JSON.parse(queryRef.current);
    if (deletedId && params.accountId === deletedId) {
      params.accountId = "";
      params.offset = 0;
      setAccountId("");
      setPage(0);
    }
    params.accountRevision = (params.accountRevision ?? 0) + 1;
    queryRef.current = JSON.stringify(params);
    setAccountRevision(params.accountRevision);
    // 使用新 key 中止变更前的请求，不能复用同 key 的在途旧快照。
    await Promise.all([loadRef.current(queryRef.current), loadCatalog(true)]);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      gate.dispose();
      catalogGate.dispose();
    };
  }, [gate, catalogGate]);

  useEffect(() => {
    void load(queryKey);
  }, [load, queryKey]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    if (!autoRefresh) return;
    // 与筛选变更共用同一个闸门：同 key 不重叠，且自动刷新取最新筛选。
    const timer = setInterval(() => void loadRef.current(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh]);

  const supplies = snapshot?.supplies ?? [];
  const requests = snapshot?.requests?.items ?? [];
  const requestTotal = snapshot?.requests?.total ?? 0;
  const summary = snapshot?.summary;

  // 账号筛选选项取 catalog 完整账号列表，避免筛选后快照被缩窄导致目录丢失。
  const accountOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const account of catalog?.accounts ?? []) map.set(account.id, account.name);
    for (const account of snapshot?.accounts ?? []) map.set(account.id, account.name);
    for (const row of supplies) if (!map.has(row.accountId)) map.set(row.accountId, row.accountName);
    return [...map.entries()];
  }, [catalog, snapshot, supplies]);

  const enginesForForm = useMemo(() => {
    const set = new Set<WorkBoardEngine>();
    for (const account of catalog?.accounts ?? []) set.add(account.engine);
    return [...set].sort();
  }, [catalog]);

  useEffect(() => {
    if (!gwEngine && enginesForForm.length) setGwEngine(enginesForForm[0] ?? "");
  }, [enginesForForm, gwEngine]);

  const catalogAccounts = useMemo(
    () => (catalog?.accounts ?? []).filter((account) => account.engine === gwEngine),
    [catalog, gwEngine],
  );

  const selectedAccount: WorkBoardCatalogAccount | null =
    catalogAccounts.find((account) => account.id === gwAccount) ?? null;

  const modelOptions = useMemo(() => selectedAccount?.models ?? [], [selectedAccount]);

  const accountDisabled = selectedAccount ? !selectedAccount.enabled : false;

  const onEngineChange = (value: WorkBoardEngine | "") => {
    setGwEngine(value);
    // 引擎换了，旧的账号 / 模型 / 别名都失效，清空避免提交过期选择。
    setGwAccount("");
    setGwModel("");
    setGwAlias("");
    setGwResult(null);
    setGwError(null);
  };

  const onAccountChange = (value: string) => {
    setGwAccount(value);
    setGwModel("");
    setGwAlias("");
    setGwResult(null);
    setGwError(null);
  };

  const onModelChange = (value: string) => {
    setGwModel(value);
    // 默认用模型名建议别名，允许用户改。
    setGwAlias(value);
    setGwResult(null);
    setGwError(null);
  };

  /** 从供给矩阵一键填入添加表单。 */
  const prefillFromSupply = (row: WorkBoardSupply) => {
    setGwEngine(row.engine);
    setGwAccount(row.accountId);
    setGwModel(row.model);
    setGwAlias(row.model);
    setGwResult(null);
    setGwError(null);
    setPrefillNote(
      row.engine === "magpie"
        ? `已填入 ${row.accountName} / ${row.model}。Magpie 侧是 provider / key 池绑定，不是单 key 绑定；别名可改后再保存。`
        : `已填入 ${row.accountName} / ${row.model}。Agent2API 侧会精确 pin 到该账号；别名可改后再保存。`,
    );
  };

  const submitGateway = async () => {
    if (submitGuard.current || gwBusy) return;
    if (!selectedAccount || !gwModel || !gwAlias.trim()) {
      setGwError("请选择引擎、账号、模型并填写对外别名");
      return;
    }
    if (accountDisabled) {
      setGwError("该账号已禁用，不能作为网关目标");
      return;
    }
    submitGuard.current = true;
    setGwBusy(true);
    setGwError(null);
    setGwResult(null);
    try {
      const result = await api.createWorkBoardGatewayModel({
        engine: selectedAccount.engine,
        accountId: selectedAccount.id,
        model: gwModel,
        alias: gwAlias.trim(),
      });
      if (!mounted.current) return;
      setGwResult({
        gatewayModel: result.gatewayModel,
        scope: result.scope,
        created: result.created,
        message: result.message,
        notes: result.notes ?? [],
      });
      setGwAlias("");
      setGwModel("");
      // 用最新 load ref 重载，避免闭包里的旧筛选覆盖刚提交后的界面。
      void loadRef.current();
      void loadCatalog();
    } catch (e) {
      if (mounted.current) setGwError((e as Error).message);
    } finally {
      submitGuard.current = false;
      if (mounted.current) setGwBusy(false);
    }
  };

  const summaryCards = summary;
  // 结果属于哪个筛选：与当前 queryKey 不一致时明确标注「上次结果 / 更新中」，不伪装成新结果。
  const resultIsStale = resultKey !== null && resultKey !== queryKey;
  const errorIsStale = errorKey !== null && errorKey !== queryKey;

  return (
    <div className="panel workboard">
      <div className="panel-head">
        <div>
          <h3>账号 × 模型 工作看板</h3>
          <p className="muted small">
            {loading && !snapshot
              ? "读取中…"
              : `${summaryCards?.accounts ?? 0} 个接入账号 · 窗口内 ${summaryCards?.trafficAccounts ?? 0} 账号 / ${summaryCards?.models ?? 0} 模型 / ${supplies.length} 条供给`}
            {updatedAt ? ` · 更新于 ${new Date(updatedAt).toLocaleTimeString()}` : ""}
          </p>
        </div>
        <div className="row">
          <label className="checkline">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            实时流 · 30秒校准
          </label>
          <button className="secondary small" disabled={loading} onClick={() => void loadRef.current()}>
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      {loading && snapshot && resultIsStale ? (
        <div className="notice">筛选已更新，正在加载新结果；下方是当前查询的上次结果，仅供参照。</div>
      ) : null}
      {error && !errorIsStale ? <div className="notice error-text">读取失败：{error}</div> : null}
      {snapshot?.notes?.length ? (
        <div className="notice">
          {snapshot.notes.map((note) => (
            <div key={note} className="muted small">
              {note}
            </div>
          ))}
        </div>
      ) : null}

      <WorkBoardMetrics snapshot={snapshot} />

      <div className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head">
          <div>
            <h3>筛选</h3>
            <p className="muted small">统计窗口、引擎与请求状态在服务端过滤；模型名与账号为精确匹配。</p>
          </div>
          <button
            className="secondary small"
            onClick={() => {
              setAccountId("");
              setModelInput("");
              setModelFilter("");
              setStatus("all");
              setEngine("all");
              setPage(0);
            }}
          >
            清除筛选
          </button>
        </div>
        <div className="workboard-form">
          <label className="field">
            统计窗口
            <select value={String(hours)} onChange={(e) => { setHours(Number(e.target.value) as WorkBoardWindow); setPage(0); }}>
              {WINDOWS.map((item) => (
                <option key={item.hours} value={String(item.hours)}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            引擎
            <select value={engine} onChange={(e) => { setEngine(e.target.value as "all" | WorkBoardEngine); setPage(0); }}>
              {ENGINES.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            账号
            <select
              value={accountId}
              onChange={(e) => {
                setAccountId(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部账号</option>
              {accountOptions.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            模型（精确）
            <input
              value={modelInput}
              placeholder="例如 gpt-4o-mini，回车生效"
              onChange={(e) => setModelInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  setModelFilter(modelInput.trim());
                  setPage(0);
                }
              }}
            />
          </label>
          <label className="field">
            请求状态
            <select
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as WorkBoardStatusFilter);
                setPage(0);
              }}
            >
              {STATUS_FILTERS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <WorkBoardCockpit snapshot={snapshot} loading={loading} stale={resultIsStale} modelFilter={modelFilter} engine={engine} streamState={streamState} />

      <WorkBoardAccounts
        accounts={snapshot?.accounts ?? []}
        now={updatedAt ?? Date.now()}
        loading={loading}
        stale={resultIsStale}
        engine={engine}
        accountId={accountId}
        onChanged={onAccountsChanged}
      />

      <div className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head">
          <div>
            <h3>供给矩阵</h3>
            <p className="muted small">
              每行是「账号 × 模型」的供给关系；速度 / 首响应只在引擎上报证据时显示，缺证据显示「—」。
            </p>
          </div>
          <span className="muted small">{supplies.length} 条</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>账号</th>
                <th>模型</th>
                <th>引擎</th>
                <th>Provider</th>
                <th>状态</th>
                <th>请求数</th>
                <th>错误</th>
                <th>成功率</th>
                <th>平均耗时</th>
                <th>首响应</th>
                <th>速度</th>
                <th>最近使用</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {supplies.map((row) => {
                const state = supplyState(row);
                return (
                  <tr key={`${row.engine}:${row.accountId}:${row.model}`}>
                    <td>
                      <div className="mono small">{row.accountName}</div>
                      <div className="muted small mono">{row.accountId}</div>
                    </td>
                    <td className="mono small">{row.model}</td>
                    <td className="muted small">{row.engine}</td>
                    <td className="muted small">{row.provider || "—"}</td>
                    <td>
                      <span className={`badge ${state.cls}`}>{state.label}</span>
                    </td>
                    <td>{fmtCount(row.requests)}</td>
                    <td>{fmtCount(row.errors)}</td>
                    <td>{fmtRate(row.successRate)}</td>
                    <td>{fmtMs(row.avgMs)}</td>
                    <td>{fmtMs(row.avgTtftMs)}</td>
                    <td>{fmtSpeed(row.tokensPerSecond)}</td>
                    <td className="small">{fmtAgo(row.lastUsedAt)}</td>
                    <td className="right">
                      <button
                        className="secondary small"
                        disabled={row.blocked || !row.enabled}
                        title={
                          row.blocked
                            ? "该供给关系已被封锁，无法添加"
                            : !row.enabled
                              ? "账号已禁用，无法添加"
                              : "把这条供给填入下方「手动添加网关模型」表单"
                        }
                        onClick={() => prefillFromSupply(row)}
                      >
                        填入添加
                      </button>
                    </td>
                  </tr>
                );
              })}
              {supplies.length === 0 ? (
                <tr>
                  <td colSpan={13} className="muted small">
                    {loading ? "读取中…" : "当前筛选条件下没有供给关系。可能还没有账号接入模型，或窗口/筛选过窄。"}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      <div className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head">
          <div>
            <h3>请求明细</h3>
            <p className="muted small">
              只展示状态、耗时、token 与错误摘要；不返回 prompt、key 或请求体。
            </p>
          </div>
          <div className="row">
            <select
              className="small"
              value={String(pageSize)}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(0);
              }}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  每页 {size}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>时间</th>
                <th>来源</th>
                <th>引擎</th>
                <th>账号</th>
                <th>模型</th>
                <th>状态</th>
                <th>耗时</th>
                <th>首响应</th>
                <th>速度</th>
                <th>Token</th>
                <th>错误</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((item: WorkBoardRequest) => {
                const rowKey = `${item.source}:${item.id}`;
                return (
                  <tr
                    key={rowKey}
                    className="workboard-clickable"
                    onClick={() => setExpandedKey(expandedKey === rowKey ? null : rowKey)}
                  >
                    <td className="small">
                      <span className="muted">{expandedKey === rowKey ? "▾" : "▸"}</span> {fmtClock(item.ts)}
                    </td>
                    <td className="muted small">{item.source}</td>
                    <td className="muted small">{item.engine}</td>
                    <td className="small">{item.accountName ?? item.accountId ?? "—"}</td>
                    <td>
                      <div className="mono small">{item.model || "—"}</div>
                      {item.upstreamModel && item.upstreamModel !== item.model ? (
                        <div className="muted small mono">→ {item.upstreamModel}</div>
                      ) : null}
                    </td>
                    <td>
                      <span className={`badge ${STATE_CLASS[item.state] ?? "stopped"}`}>
                        {STATE_LABEL[item.state] ?? item.state}
                        {item.status !== null ? ` · ${item.status}` : ""}
                      </span>
                    </td>
                    <td className="small">{fmtMs(item.ms)}</td>
                    <td className="small">{fmtMs(item.ttftMs)}</td>
                    <td className="small">{fmtSpeed(item.tokensPerSecond)}</td>
                    <td className="small">
                      {fmtCount(item.totalTokens)}
                      {item.inputTokens !== null || item.outputTokens !== null ? (
                        <div className="muted small">
                          in {fmtCount(item.inputTokens)} / out {fmtCount(item.outputTokens)}
                        </div>
                      ) : null}
                    </td>
                    <td className="small error-text">{item.error ?? "—"}</td>
                  </tr>
                );
              })}
              {requests.length === 0 ? (
                <tr>
                  <td colSpan={11} className="muted small">
                    {loading ? "读取中…" : "当前筛选条件下没有请求记录。"}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {expandedKey
          ? (() => {
              const item = requests.find((entry) => `${entry.source}:${entry.id}` === expandedKey);
              if (!item) return null;
              return (
                <div className="workboard-detail">
                  <div className="kv">
                    <dt>请求 ID</dt>
                    <dd className="mono">
                      {item.source} / {String(item.id)}
                    </dd>
                    <dt>时间</dt>
                    <dd>
                      {fmtClock(item.ts)}（{fmtAgo(item.ts)}）
                    </dd>
                    <dt>引擎</dt>
                    <dd>{item.engine}</dd>
                    <dt>Provider</dt>
                    <dd>{item.provider ?? "—"}</dd>
                    <dt>账号</dt>
                    <dd>
                      {item.accountName ?? "—"}
                      {item.accountId ? ` · ${item.accountId}` : ""}
                    </dd>
                    <dt>请求模型</dt>
                    <dd className="mono">{item.model || "—"}</dd>
                    <dt>上游模型</dt>
                    <dd className="mono">{item.upstreamModel ?? "—"}</dd>
                    <dt>状态</dt>
                    <dd>
                      {STATE_LABEL[item.state] ?? item.state}
                      {item.status !== null ? ` · HTTP ${item.status}` : ""}
                    </dd>
                    <dt>总耗时</dt>
                    <dd>{fmtMs(item.ms)}</dd>
                    <dt>首响应</dt>
                    <dd>{fmtMs(item.ttftMs)}（引擎 TTFB，非严格 token 时间）</dd>
                    <dt>速度</dt>
                    <dd>{fmtSpeed(item.tokensPerSecond)}</dd>
                    <dt>Token</dt>
                    <dd>
                      in {fmtCount(item.inputTokens)} · out {fmtCount(item.outputTokens)} · 合计{" "}
                      {fmtCount(item.totalTokens)}
                    </dd>
                    <dt>尝试次数</dt>
                    <dd>{item.attempts ?? "—"}</dd>
                    <dt>流式</dt>
                    <dd>{item.stream === null ? "—" : item.stream ? "是" : "否"}</dd>
                    <dt>错误</dt>
                    <dd>{item.error ?? "—"}</dd>
                  </div>
                  <p className="muted small">
                    出于安全考虑，本面板不展示 prompt、key 或请求体内容。
                  </p>
                </div>
              );
            })()
          : null}
        <div className="row" style={{ marginTop: 10 }}>
          <button
            className="secondary small"
            disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            上一页
          </button>
          <span className="muted small">
            第 {page + 1} 页 · 共 {requestTotal} 条
          </span>
          <button
            className="secondary small"
            disabled={requestTotal <= (page + 1) * pageSize}
            onClick={() => setPage((p) => p + 1)}
          >
            下一页
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>手动添加网关模型</h3>
            <p className="muted small">
              选引擎 → 选账号 → 选该账号当前可供给的模型 → 填对外别名。保存由服务端校验并回读最终 model id。
            </p>
          </div>
        </div>

        <div className="workboard-form">
          <label className="field">
            引擎
            <select value={gwEngine} onChange={(e) => onEngineChange(e.target.value as WorkBoardEngine | "")}>
              {enginesForForm.length === 0 ? <option value="">暂无可用引擎</option> : null}
              {enginesForForm.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            账号
            <select value={gwAccount} onChange={(e) => onAccountChange(e.target.value)}>
              <option value="">请选择账号</option>
              {catalogAccounts.map((account) => (
                <option key={account.id} value={account.id} disabled={!account.enabled}>
                  {account.name}
                  {account.scope === "provider" ? "（provider 池）" : "（可精确 pin）"}
                  {!account.enabled ? "（已禁用）" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            模型（仅列出该账号可供给的）
            <select
              value={gwModel}
              onChange={(e) => onModelChange(e.target.value)}
              disabled={!selectedAccount || modelOptions.length === 0}
            >
              <option value="">
                {modelOptions.length ? "请选择模型" : "该账号暂无可供给模型"}
              </option>
              {modelOptions.map((model) => (
                <option key={model.id} value={model.id} disabled={!model.available}>
                  {model.name ?? model.id}
                  {model.available ? "" : `（${model.reason ?? "不可用"}）`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            对外别名（客户端使用的 model id）
            <input
              value={gwAlias}
              onChange={(e) => setGwAlias(e.target.value)}
              placeholder="默认与模型同名，可修改"
            />
          </label>
        </div>

        {selectedAccount ? (
          <div className="workboard-scope">
            <div>
              绑定语义：
              {selectedAccount.scope === "account" ? (
                <span className="mono">account</span>
              ) : (
                <span className="mono">provider</span>
              )}
            </div>
            <p className="muted small">
              {selectedAccount.scope === "account"
                ? "Agent2API 会用 routing group 的 accounts 白名单把这个别名精确 pin 到所选账号，不会被同 provider 的其它账号抢走；新别名不会覆盖原有配置。"
                : "Magpie 侧只有 provider / key 池这一层语义：这个别名会绑定到该 provider 的 key 池，由池内任意可用 key 承接——不是单 key 绑定，也不能保证固定由所选账号承接。"}
            </p>
          </div>
        ) : null}

        {gwError ? <div className="notice error-text">{gwError}</div> : null}
        {prefillNote ? <div className="notice">{prefillNote}</div> : null}
        {gwResult ? (
          <div className="notice">
            <div>
              {gwResult.created ? "已添加" : "已存在"}，最终对外 model id：
              <span className="mono"> {gwResult.gatewayModel}</span>
            </div>
            <div className="muted small">{gwResult.message}</div>
            <div className="muted small">
              实际绑定语义：{gwResult.scope === "account" ? "精确账号（account）" : "提供商 / key 池（provider）"}
            </div>
            {gwResult.notes.map((note) => (
              <div key={note} className="muted small">
                {note}
              </div>
            ))}
          </div>
        ) : null}

        <div className="row" style={{ marginTop: 10 }}>
          <button
            onClick={() => void submitGateway()}
            disabled={gwBusy || !selectedAccount || !gwModel || !gwAlias.trim() || accountDisabled}
          >
            {gwBusy ? "保存中…" : "保存到网关"}
          </button>
          {accountDisabled ? <span className="muted small">该账号已禁用，不能选为网关目标。</span> : null}
        </div>
      </div>
    </div>
  );
}
