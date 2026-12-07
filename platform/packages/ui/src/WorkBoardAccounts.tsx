import { useEffect, useMemo, useRef, useState } from "react";
import { api, type MeshAccountRow } from "./api.js";
import { accountActivity, accountChanges, accountHealth, accountManagementId, IDLE_DAYS, type AccountActivityKind } from "./account-activity.js";
import { providerDraft } from "./magpie-provider.js";

type AccountRow = MeshAccountRow & { lastUsedSource?: "agent2api" | "gateway" | null };

interface Props {
  accounts: AccountRow[];
  now: number;
  loading: boolean;
  stale: boolean;
  engine: "all" | "agent2api" | "magpie";
  accountId: string;
  onChanged: (deletedId?: string) => Promise<unknown>;
}

const PAGE_SIZE = 20;

export default function WorkBoardAccounts({ accounts, now, loading, stale, engine, accountId, onChanged }: Props) {
  const [search, setSearch] = useState("");
  const [activityFilter, setActivityFilter] = useState<"all" | AccountActivityKind>("all");
  const [page, setPage] = useState(0);
  const [target, setTarget] = useState<AccountRow | null>(null);
  const [action, setAction] = useState<"configure" | "delete" | null>(null);
  const [name, setName] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [priority, setPriority] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const guard = useRef(false);
  const mounted = useRef(true);
  const editorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (target) editorRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [target, action]);
  useEffect(() => { setPage(0); }, [search, activityFilter, engine, accountId]);

  const scoped = useMemo(() => accounts.filter((account) =>
    (engine === "all" || account.engine === engine) && (!accountId || account.id === accountId),
  ), [accounts, engine, accountId]);
  const counts = useMemo(() => {
    const result = { active: 0, recent: 0, idle: 0, unknown: 0 };
    for (const account of scoped) result[accountActivity(account.lastUsedAt, now).kind] += 1;
    return result;
  }, [scoped, now]);
  const filtered = useMemo(() => {
    const text = search.trim().toLocaleLowerCase();
    return scoped.filter((account) =>
      (!text || `${account.name} ${account.id} ${account.provider}`.toLocaleLowerCase().includes(text)) &&
      (activityFilter === "all" || accountActivity(account.lastUsedAt, now).kind === activityFilter),
    ).sort((left, right) => (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) || left.name.localeCompare(right.name));
  }, [scoped, search, activityFilter, now]);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
  const visible = filtered.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const targetStillExists = target && scoped.some((account) => account.id === target.id && account.engine === target.engine);

  const open = (account: AccountRow, nextAction: "configure" | "delete") => {
    if (guard.current) return;
    setTarget(account);
    setAction(nextAction);
    setName(account.name);
    setEnabled(account.enabled);
    setPriority(account.priority === null ? "" : String(account.priority));
    setConfirmation("");
    setError(null);
    setNotice(null);
  };

  const submit = async () => {
    if (!target || !targetStillExists || !action || guard.current || stale) return;
    const id = accountManagementId(target);
    if (!id) { setError("缺少账号管理标识，无法操作"); return; }
    if (action === "delete" && confirmation !== target.name) return;
    guard.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    let changed = false;
    try {
      if (action === "delete") {
        if (target.engine === "magpie") await api.deleteMagpieProvider(id);
        else await api.deleteAgent2ApiAccount(id);
      } else {
        const changes = accountChanges(target, name, enabled, priority);
        if (!Object.keys(changes).length) throw new Error("没有配置变更");
        if (target.engine === "magpie") {
          // 保存前重新取配置，保留模型与连接设置，绝不把 GET 的密钥掩码写回。
          const latest = await api.magpieProviders();
          const provider = latest.providers.find((item) => item.id === id);
          if (!provider) throw new Error("该 provider 池已不存在，请刷新后重试");
          await api.saveMagpieProvider({ ...providerDraft(provider), ...changes, id });
        } else {
          await api.updateAgent2ApiAccount(id, changes);
        }
      }
      changed = true;
      if (!mounted.current) return;
      setTarget(null);
      setAction(null);
      setNotice(action === "delete" ? `已删除「${target.name}」。` : `已保存「${name.trim()}」的配置。`);
      await onChanged(action === "delete" ? target.id : undefined);
    } catch (e) {
      if (mounted.current) setError(`${changed ? "操作已成功，但列表刷新失败，请手动刷新：" : ""}${(e as Error).message}`);
    } finally {
      guard.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <section className="panel" style={{ marginBottom: 14 }} aria-label="账号状态与管理">
      <div className="panel-head">
        <div>
          <h3>账号状态与管理</h3>
          <p className="muted small">完整接入清单，含零流量账号；不随请求窗口、模型或请求结果缩减。使用活跃度与健康状态分别显示。</p>
        </div>
        <span className="muted small">{scoped.length} 个账号 / provider 池</span>
      </div>
      <div className="row" style={{ marginBottom: 10 }}>
        <span className="badge running">活跃 {counts.active}</span>
        <span className="badge stopped">近期使用 {counts.recent}</span>
        <span className="badge starting">长期未使用 {counts.idle}</span>
        <span className="badge stopped">暂无记录 {counts.unknown}</span>
      </div>
      <div className="workboard-form">
        <label className="field">查找账号
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="名称、ID 或 provider" />
        </label>
        <label className="field">使用活跃度
          <select value={activityFilter} onChange={(e) => setActivityFilter(e.target.value as typeof activityFilter)}>
            <option value="all">全部活跃状态</option>
            <option value="active">活跃（24 小时内）</option>
            <option value="recent">近期使用（1–6 天）</option>
            <option value="idle">长期未使用（7 天及以上）</option>
            <option value="unknown">暂无使用记录</option>
          </select>
        </label>
      </div>
      <p className="muted small">活跃：24 小时内有使用记录；长期未使用：≥ {IDLE_DAYS} 天，按完整天数显示。最近使用取保留日志，不代表账号从未使用；Magpie 仅统计平台网关的 provider 池流量，无法归属单个 key。</p>
      {notice ? <div role="status" className="notice">{notice}</div> : null}
      {error ? <div role="alert" className="notice error-text">{error}</div> : null}
      {target && action ? (
        <div ref={editorRef} className="workboard-detail" role="region" aria-label={action === "delete" ? "删除账号确认" : "配置账号"}>
          <div className="panel-head">
            <h4>{action === "delete" ? "删除确认" : "配置账号"} · {target.name}</h4>
            <button type="button" className="secondary small" disabled={busy} onClick={() => { setTarget(null); setAction(null); setError(null); }}>取消</button>
          </div>
          <p className="muted small mono">{target.engine} · {accountManagementId(target)}</p>
          {target.engine === "magpie" ? <p className="error-text">此操作作用于整个 Magpie provider / key 池，不是单个 key；会影响该池下所有模型与调用。</p> : null}
          {!targetStillExists ? <p className="error-text">账号已不在当前清单，请取消并刷新后重试。</p> : null}
          {action === "delete" ? (
            <>
              <p className="error-text">将从本地引擎删除此{target.engine === "magpie" ? " provider 池及其连接配置" : "账号及其连接配置"}，不可撤销，不会注销上游账号。已有网关绑定可能失效，请先检查路由。</p>
              <label className="field">输入完整名称确认删除
                <input autoComplete="off" value={confirmation} disabled={busy} onChange={(e) => setConfirmation(e.target.value)} placeholder={target.name} />
              </label>
              <button type="button" className="danger" style={{ marginTop: 10 }} disabled={busy || stale || !targetStillExists || confirmation !== target.name} onClick={() => void submit()}>{busy ? "删除中…" : "确认删除"}</button>
            </>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
              <fieldset disabled={busy || stale || !targetStillExists} className="workboard-account-fields">
                <div className="workboard-form">
                  <label className="field">账号名称<input required value={name} onChange={(e) => setName(e.target.value)} /></label>
                  {target.engine === "agent2api" ? <label className="field">调度优先级<input type="number" step="1" value={priority} onChange={(e) => setPriority(e.target.value)} placeholder="留空保留原值" /></label> : null}
                </div>
                {target.engine === "agent2api" ? <label className="checkline"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />启用账号</label> : null}
                <p className="muted small">{target.engine === "agent2api" ? "只修改名称、启用状态与优先级" : "Magpie provider 池仅支持修改名称，不提供启用开关"}，保留原凭据和模型配置，不展示密钥。</p>
                <button type="submit" disabled={!name.trim()}>{busy ? "保存中…" : "保存配置"}</button>
              </fieldset>
            </form>
          )}
        </div>
      ) : null}
      <div className="table-wrap" style={{ marginTop: 12 }}>
        <table>
          <thead><tr><th>账号 / provider 池</th><th>引擎 / Provider</th><th>使用活跃度</th><th>健康状态</th><th>最近使用</th><th>操作</th></tr></thead>
          <tbody>
            {visible.map((account) => {
              const activity = accountActivity(account.lastUsedAt, now);
              const health = accountHealth(account);
              return <tr key={`${account.engine}:${account.id}`}>
                <td><div>{account.name}</div><div className="muted small mono">{account.id}</div>{account.engine === "magpie" ? <div className="muted small">provider / key 池</div> : null}</td>
                <td className="small">{account.engine}<div className="muted">{account.provider}</div></td>
                <td><span className={`badge ${activity.cls}`}>{activity.label}</span></td>
                <td title={account.flags.join("；")}><span className={`badge ${health.cls}`}>{health.label}</span></td>
                <td className="small">{activity.days === null ? "暂无使用记录" : new Date(account.lastUsedAt!).toLocaleString()}<div className="muted small">{account.engine === "magpie" ? "仅平台网关 · 池级记录" : "引擎保留日志"}</div></td>
                <td><div className="row">
                  <button type="button" className="secondary small" aria-label={`配置 ${account.name}`} disabled={busy || stale} onClick={() => open(account, "configure")}>配置</button>
                  <button type="button" className="danger small" aria-label={`删除 ${account.name}`} disabled={busy || stale} onClick={() => open(account, "delete")}>删除</button>
                </div></td>
              </tr>;
            })}
            {!visible.length ? <tr><td colSpan={6} className="muted small">{loading ? "读取账号中…" : "没有符合条件的账号。"}</td></tr> : null}
          </tbody>
        </table>
      </div>
      <div className="row" style={{ marginTop: 10 }}>
        <button className="secondary small" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>上一页账号</button>
        <span className="muted small">第 {currentPage + 1} / {Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))} 页 · 共 {filtered.length} 个 · 每页 {PAGE_SIZE} 个</span>
        <button className="secondary small" disabled={(currentPage + 1) * PAGE_SIZE >= filtered.length} onClick={() => setPage(currentPage + 1)}>下一页账号</button>
      </div>
    </section>
  );
}
