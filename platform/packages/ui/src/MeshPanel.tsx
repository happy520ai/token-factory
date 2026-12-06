import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type CatalogSyncReport, type MeshManufacture, type MeshSnapshot } from "./api.js";

const STATUS_LABEL: Record<string, string> = {
  ok: "正常",
  expiring: "临期",
  idle: "闲置",
  empty: "无额度",
  disabled: "已禁用",
  degraded: "凭证异常",
  throttled: "容量受限",
  unknown: "未知",
};

function statusClass(status: string): string {
  switch (status) {
    case "ok":
      return "running";
    case "expiring":
    case "throttled":
    case "unknown":
      return "starting";
    case "empty":
    case "degraded":
      return "failed";
    default:
      return "stopped";
  }
}

function fmtTime(ts: number | null): string {
  if (!ts) return "—";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function fmtExpiry(ts: number | null): string {
  if (!ts) return "—";
  const diff = ts - Date.now();
  if (diff <= 0) return "已到期";
  const days = Math.floor(diff / 86_400_000);
  if (days >= 1) return `${days} 天后`;
  return `${Math.max(1, Math.floor(diff / 3_600_000))} 小时后`;
}

export default function MeshPanel() {
  const [mesh, setMesh] = useState<MeshSnapshot | null>(null);
  const [mfg, setMfg] = useState<MeshManufacture | null>(null);
  const [tab, setTab] = useState<"mesh" | "manufacture">("mesh");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applyMsg, setApplyMsg] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // 模型目录同步：台账来自控制面的每日轮次，按钮只是把同一轮子立刻跑一次。
  const [sync, setSync] = useState<CatalogSyncReport | null>(null);
  const [syncMeta, setSyncMeta] = useState<{ running: boolean; nextIntervalMs: number; enabled: boolean } | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);

  const loadSync = useCallback(async () => {
    try {
      const result = await api.catalogSyncState();
      setSync(result.state);
      setSyncMeta({ running: result.running, nextIntervalMs: result.nextIntervalMs, enabled: result.enabled });
    } catch {
      // 台账读不到不影响调度网本身，界面按「从未同步」显示
    }
  }, []);

  const runSync = async () => {
    setSyncBusy(true);
    try {
      const report = await api.runCatalogSync({ revive: true });
      setSync(report);
      setApplyMsg(
        `目录同步：成功 ${report.refreshed}、跳过 ${report.skipped}、失败 ${report.failed}，清单 ${report.models} 条；`
          + `冷账号唤醒 ${report.revival.filter((item) => item.outcome === "revived").length} 家`,
      );
      setMesh(await api.refreshMesh());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSyncBusy(false);
      void loadSync();
    }
  };

  const load = useCallback(async () => {
    try {
      setMesh(await api.mesh());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const loadMfg = useCallback(async (refresh = false) => {
    try {
      setMfg(await api.meshManufacture(refresh));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    void loadSync();
  }, [loadSync]);

  useEffect(() => {
    if (tab === "manufacture" && !mfg) void loadMfg();
  }, [tab, mfg, loadMfg]);

  const refresh = async () => {
    setBusy(true);
    try {
      setMesh(await api.refreshMesh());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectVisible = () => {
    setSelected(new Set((mesh?.actions ?? []).map((action) => action.id)));
  };

  const apply = async () => {
    if (!selected.size) return;
    setBusy(true);
    setApplyMsg(null);
    try {
      const result = await api.applyMeshActions([...selected]);
      const ok = result.results.filter((item) => item.ok).length;
      const failed = result.results.filter((item) => !item.ok);
      setApplyMsg(
        `已应用 ${ok}/${result.results.length}` +
          (failed.length
            ? `；失败 ${failed.length} 条：${failed
                .slice(0, 3)
                .map((item) => item.error ?? item.id)
                .join("；")}`
            : ""),
      );
      setSelected(new Set());
      setMesh(await api.refreshMesh());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const checkinAll = async () => {
    setBusy(true);
    try {
      await api.checkinAllAgent2Api();
      setMfg(await api.meshManufacture(true));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const models = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return (mesh?.models ?? [])
      .filter((row) => !keyword || row.model.toLowerCase().includes(keyword))
      .slice(0, 80);
  }, [mesh, query]);

  const accounts = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return (mesh?.accounts ?? []).filter((row) => {
      if (statusFilter !== "all" && row.status !== statusFilter) return false;
      if (!keyword) return true;
      return (
        row.name.toLowerCase().includes(keyword) ||
        row.provider.toLowerCase().includes(keyword) ||
        row.id.toLowerCase().includes(keyword)
      );
    });
  }, [mesh, query, statusFilter]);

  const summary = mesh?.summary;

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>账号调度网</h3>
          <p className="muted small">
            {mesh
              ? `${summary?.accounts ?? 0} 个账号 · ${summary?.models ?? 0} 个模型 · ${summary?.actions ?? 0} 条建议 · 生成于 ${new Date(mesh.generatedAt).toLocaleTimeString()}`
              : "读取中…"}
          </p>
        </div>
        <div className="row">
          <button className="secondary small" disabled={busy} onClick={() => void refresh()}>
            {busy ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      <div className="row" style={{ marginBottom: 12 }}>
        <button
          className={tab === "mesh" ? "small" : "secondary small"}
          onClick={() => setTab("mesh")}
        >
          调度网
        </button>
        <button
          className={tab === "manufacture" ? "small" : "secondary small"}
          onClick={() => setTab("manufacture")}
        >
          免费制造
        </button>
        <input
          className="small"
          style={{ minWidth: 220 }}
          placeholder="搜索模型 / 账号 / provider"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {tab === "mesh" ? (
          <select className="small" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="all">全部状态</option>
            {Object.entries(STATUS_LABEL).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        ) : null}
      </div>

      {error ? <div className="notice error-text">读取失败：{error}</div> : null}
      {mesh?.notes?.length ? (
        <div className="notice">
          {mesh.notes.map((note) => (
            <div key={note} className="muted small">
              {note}
            </div>
          ))}
        </div>
      ) : null}

      {tab === "mesh" ? (
        <>
          <div className="cards" style={{ marginBottom: 14 }}>
            <div className="card">
              <div className="card-title">账号</div>
              <div className="metric">{summary?.accounts ?? "—"}</div>
              <div className="muted small">
                启用 {summary?.enabled ?? 0} · 禁用 {summary?.disabled ?? 0}
              </div>
            </div>
            <div className="card">
              <div className="card-title">临期 / 闲置</div>
              <div className="metric">
                {summary?.expiring ?? 0} / {summary?.idle ?? 0}
              </div>
              <div className="muted small">临期 = 窗口内到期；闲置 = 长期无请求</div>
            </div>
            <div className="card">
              <div className="card-title">无额度 / 异常</div>
              <div className="metric">
                {summary?.empty ?? 0} / {summary?.degraded ?? 0}
              </div>
              <div className="muted small">成功率低于 50% 且样本 ≥5 判为异常</div>
            </div>
            <div className="card">
              <div className="card-title">建议动作</div>
              <div className="metric">{summary?.actions ?? 0}</div>
              <div className="muted small">勾选后一键应用，不会自动改账号</div>
            </div>
          </div>

          <div className="panel" style={{ marginBottom: 14 }}>
            <div className="panel-head">
              <div>
                <h3>模型目录同步（每天一次）</h3>
                <p className="muted small">
                  强制各家上游重拉清单；对「没有可用目录账号」的家，拿一条禁用账号试唤醒 ——
                  探针通了才保持启用，不通自动禁用回去。
                </p>
              </div>
              <div className="row">
                <button className="secondary small" disabled={syncBusy} onClick={() => void loadSync()}>
                  读台账
                </button>
                <button className="small" disabled={syncBusy || syncMeta?.running} onClick={() => void runSync()}>
                  {syncBusy || syncMeta?.running ? "同步中…" : "立即同步"}
                </button>
              </div>
            </div>
            <p className="muted small">
              上次：
              {sync
                ? `${fmtTime(sync.at)}（成功 ${sync.refreshed} / 跳过 ${sync.skipped} / 失败 ${sync.failed}，`
                  + `清单 ${sync.models} 条，唤醒 ${(sync.revival ?? []).filter((item) => item.outcome === "revived").length} 家）`
                : "本机还没跑过内置同步（脚本版台账见 data/logs/model-sync-report.json）"}
              {syncMeta && syncMeta.enabled === false ? " · 定时已关闭（PLATFORM_MODEL_REFRESH=off）" : ""}
              {sync?.error ? ` · 上轮错误：${sync.error}` : ""}
            </p>
            {(sync?.gaps ?? []).length ? (
              <div className="notice">
                仍刷不到目录的家：{(sync?.gaps ?? []).slice(0, 8).join("、")}
                {(sync?.gaps ?? []).length > 8 ? ` 等 ${(sync?.gaps ?? []).length} 家` : ""}
                （多数是该家已没有任何可用账号，需要重新登录或导入账号）
              </div>
            ) : null}
          </div>

          <div className="panel" style={{ marginBottom: 14 }}>
            <div className="panel-head">
              <div>
                <h3>建议动作（半自动）</h3>
                <p className="muted small">
                  只改启用/禁用、签到、刷新额度；优先级路由仍由 RoutingPolicy 自动跑临期优先 + 分摊。
                </p>
              </div>
              <div className="row">
                <button className="secondary small" onClick={selectVisible} disabled={!mesh?.actions.length}>
                  全选
                </button>
                <button className="small" disabled={busy || !selected.size} onClick={() => void apply()}>
                  应用选中（{selected.size}）
                </button>
              </div>
            </div>
            {applyMsg ? <div className="notice">{applyMsg}</div> : null}
            {mesh?.actions.length ? (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th style={{ width: 36 }} />
                      <th>账号</th>
                      <th>Provider</th>
                      <th>动作</th>
                      <th>级别</th>
                      <th>原因</th>
                    </tr>
                  </thead>
                  <tbody>
                    {mesh.actions.map((action) => (
                      <tr key={action.id}>
                        <td>
                          <input
                            type="checkbox"
                            checked={selected.has(action.id)}
                            onChange={() => toggle(action.id)}
                          />
                        </td>
                        <td className="mono small">{action.accountName}</td>
                        <td className="muted small">{action.provider}</td>
                        <td>
                          <span className={`badge ${action.severity === "critical" ? "failed" : action.severity === "warn" ? "starting" : "stopped"}`}>
                            {action.kind}
                          </span>
                        </td>
                        <td className="muted small">{action.severity}</td>
                        <td className="small">{action.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted small">当前没有需要处理的建议。</p>
            )}
          </div>

          <div className="panel" style={{ marginBottom: 14 }}>
            <div className="panel-head">
              <h3>模型 × 账号矩阵</h3>
              <p className="muted small">按可用账号数排序，最多显示 80 个模型</p>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>可用</th>
                    <th>被 block</th>
                    <th>账号（余额 · 到期）</th>
                  </tr>
                </thead>
                <tbody>
                  {models.map((row) => (
                    <tr key={row.model}>
                      <td className="mono small">{row.model}</td>
                      <td>{row.available}</td>
                      <td className="muted">{row.blocked}</td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          {row.accounts.slice(0, 8).map((cell) => (
                            <span
                              key={cell.accountId}
                              className={`badge ${cell.blocked ? "failed" : "running"}`}
                              title={`${cell.accountId} · ${cell.state}${cell.remaining !== null ? ` · 剩 ${cell.remaining}` : ""}`}
                            >
                              {cell.name}
                              {cell.remaining !== null ? ` ·${cell.remaining}` : ""}
                              {cell.expiry ? ` ·${fmtExpiry(cell.expiry)}` : ""}
                            </span>
                          ))}
                          {row.accounts.length > 8 ? (
                            <span className="muted small">+{row.accounts.length - 8}</span>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {!models.length ? (
                    <tr>
                      <td colSpan={4} className="muted small">
                        没有匹配的模型队列（可能需要先让网关跑一段流量）。
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>

          <div className="panel">
            <div className="panel-head">
              <h3>账号健康台账</h3>
              <p className="muted small">{accounts.length} 个账号</p>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>账号</th>
                    <th>Provider</th>
                    <th>状态</th>
                    <th>余额</th>
                    <th>最早到期</th>
                    <th>最后使用</th>
                    <th>成功率</th>
                    <th>模型数</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((row) => (
                    <tr key={row.id}>
                      <td className="mono small">{row.name}</td>
                      <td className="muted small">{row.provider}</td>
                      <td>
                        <span className={`badge ${statusClass(row.status)}`}>
                          {STATUS_LABEL[row.status] ?? row.status}
                        </span>
                      </td>
                      <td>{row.remaining ?? "—"}</td>
                      <td className="small">{fmtExpiry(row.soonestExpiry)}</td>
                      <td className="small">{fmtTime(row.lastUsedAt)}</td>
                      <td className="small">
                        {row.successRate === null ? "—" : `${Math.round(row.successRate * 100)}%`}
                      </td>
                      <td className="muted small">{row.modelCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : (
        <div className="panel">
          <div className="panel-head">
            <div>
              <h3>免费 token 制造</h3>
              <p className="muted small">
                {mfg ? mfg.note : "读取中…"}
                {mfg ? ` · 自动签到 ${mfg.autoCheckin ? "开" : "关"}` : ""}
              </p>
            </div>
            <div className="row">
              <button className="secondary small" disabled={busy} onClick={() => void loadMfg(true)}>
                刷新
              </button>
              <button className="small" disabled={busy} onClick={() => void checkinAll()}>
                全部签到
              </button>
            </div>
          </div>
          {mfg?.unconnectedBenefits != null ? (
            <div className="notice">
              还有 {mfg.unconnectedBenefits} 家免费 provider 未接入——去「福利」页粘贴 key 接入后，会自动进入调度网并参与调度。
            </div>
          ) : null}
          {mfg?.providers.length ? (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>账号</th>
                    <th>今日已签</th>
                    <th>待签</th>
                  </tr>
                </thead>
                <tbody>
                  {mfg.providers.map((row) => (
                    <tr key={row.id}>
                      <td className="mono small">{row.label}</td>
                      <td>{row.accounts}</td>
                      <td>{row.done}</td>
                      <td className="muted">{row.pending}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted small">没有可签到的账号，或引擎未返回签到中心。</p>
          )}
        </div>
      )}
    </div>
  );
}
