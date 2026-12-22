import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchZcodePools,
  mapZcodePool,
  refreshZcodePool,
  type ZcodePool,
  type ZcodePoolModel,
  type ZcodePoolsSnapshot,
} from "./pool-models-api.js";
import { subscribeVisibleRefresh } from "./visible-refresh.js";
import "./pool-models.css";

type ActionState =
  | { kind: "refreshing"; poolId: string }
  | { kind: "mapping"; poolId: string }
  | null;

function engineLabel(engine: ZcodePool["engine"]): string {
  if (engine === "agent2api") return "Agent2API";
  if (engine === "magpie") return "Magpie";
  return "平台内置";
}

function poolInitialSelected(pool: ZcodePool): string[] {
  return pool.models.filter((model) => model.mapped).map((model) => model.id);
}

function modelTags(model: ZcodePoolModel): string[] {
  const tags: string[] = [];
  if (model.kind && model.kind !== "chat") tags.push(model.kind);
  if (model.supportsReasoning || model.reasoningLevels?.length) {
    tags.push(model.reasoningLevels?.length ? `推理 ${model.reasoningLevels.join("/")}` : "支持推理");
  }
  if (model.inputModalities?.includes("image")) tags.push("图像输入");
  return tags;
}

function pruneDrafts(snapshot: ZcodePoolsSnapshot, drafts: Record<string, string[]>): Record<string, string[]> {
  const byPool = new Map(snapshot.pools.map((pool) => [pool.id, new Set(pool.models.map((model) => model.id))]));
  const next: Record<string, string[]> = {};
  for (const [poolId, ids] of Object.entries(drafts)) {
    const known = byPool.get(poolId);
    if (!known) continue;
    next[poolId] = ids.filter((id) => known.has(id));
  }
  return next;
}

export default function ModelPoolsPanel() {
  const [snapshot, setSnapshot] = useState<ZcodePoolsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [poolQuery, setPoolQuery] = useState("");
  const [selectedPoolId, setSelectedPoolId] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string[]>>({});
  const [action, setAction] = useState<ActionState>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastEvidence, setLastEvidence] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const load = useCallback(async (options: { silent?: boolean } = {}): Promise<boolean> => {
    const seq = ++requestSeq.current;
    if (!options.silent) setLoading(true);
    try {
      const data = await fetchZcodePools();
      if (seq !== requestSeq.current) return true;
      setSnapshot(data);
      setDrafts((current) => pruneDrafts(data, current));
      setSelectedPoolId((current) => (
        current && data.pools.some((pool) => pool.id === current) ? current : data.pools[0]?.id ?? null
      ));
      setLoadError(null);
      return true;
    } catch (error) {
      if (seq === requestSeq.current && !options.silent) {
        setLoadError(error instanceof Error ? error.message : "加载号池目录失败");
      }
      return false;
    } finally {
      if (seq === requestSeq.current && !options.silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () => subscribeVisibleRefresh(() => load({ silent: true }), {
      intervalMs: 60_000,
      isEnabled: () => action === null,
    }),
    [action, load],
  );

  const filteredPools = useMemo(() => {
    const pools = snapshot?.pools ?? [];
    const q = poolQuery.trim().toLowerCase();
    if (!q) return pools;
    return pools.filter((pool) =>
      pool.name.toLowerCase().includes(q)
      || pool.provider.toLowerCase().includes(q)
      || pool.id.toLowerCase().includes(q)
      || engineLabel(pool.engine).toLowerCase().includes(q)
      || pool.models.some((model) =>
        model.id.toLowerCase().includes(q) || (model.name ?? "").toLowerCase().includes(q)),
    );
  }, [poolQuery, snapshot]);

  const selectedPool = useMemo<ZcodePool | null>(() => {
    const pools = snapshot?.pools ?? [];
    return pools.find((pool) => pool.id === selectedPoolId) ?? null;
  }, [selectedPoolId, snapshot]);

  const initialSelected = useMemo<Set<string>>(() => {
    return new Set(selectedPool ? poolInitialSelected(selectedPool) : []);
  }, [selectedPool]);

  const selectedSet = useMemo<Set<string>>(() => {
    if (!selectedPool) return new Set();
    const draft = drafts[selectedPool.id];
    return draft ? new Set(draft) : new Set(initialSelected);
  }, [drafts, initialSelected, selectedPool]);

  const pendingChanges = useMemo(() => {
    if (!selectedPool) return { added: [] as string[], removed: [] as string[], changed: false };
    const added = [...selectedSet].filter((id) => !initialSelected.has(id));
    const removed = [...initialSelected].filter((id) => !selectedSet.has(id));
    return { added, removed, changed: added.length > 0 || removed.length > 0 };
  }, [initialSelected, selectedPool, selectedSet]);

  const filteredModels = useMemo<ZcodePoolModel[]>(() => {
    if (!selectedPool) return [];
    const q = modelQuery.trim().toLowerCase();
    if (!q) return selectedPool.models;
    return selectedPool.models.filter((model) =>
      model.id.toLowerCase().includes(q)
      || (model.name ?? "").toLowerCase().includes(q)
      || modelTags(model).some((tag) => tag.toLowerCase().includes(q)));
  }, [modelQuery, selectedPool]);

  const allFilteredChecked = filteredModels.length > 0 && filteredModels.every((model) => selectedSet.has(model.id));
  const totals = useMemo(() => {
    const pools = snapshot?.pools ?? [];
    return {
      pools: pools.length,
      models: pools.reduce((sum, pool) => sum + pool.availableCount, 0),
      mapped: snapshot?.selectedCount ?? 0,
    };
  }, [snapshot]);

  const clearActionMessages = () => {
    setNotice(null);
    setActionError(null);
    setLastEvidence(null);
  };

  const choosePool = (poolId: string) => {
    setSelectedPoolId(poolId);
    setModelQuery("");
    clearActionMessages();
  };

  const setSelection = useCallback((pool: ZcodePool, updater: (current: Set<string>) => Set<string>) => {
    setDrafts((all) => {
      const currentDraft = all[pool.id];
      const current = new Set(currentDraft ?? poolInitialSelected(pool));
      return { ...all, [pool.id]: [...updater(current)] };
    });
    setNotice(null);
    setActionError(null);
    setLastEvidence(null);
  }, []);

  const toggleModel = (pool: ZcodePool, model: ZcodePoolModel, checked: boolean) => {
    setSelection(pool, (current) => {
      const next = new Set(current);
      if (checked) next.add(model.id);
      else next.delete(model.id);
      return next;
    });
  };

  const setFiltered = (pool: ZcodePool, checked: boolean) => {
    setSelection(pool, (current) => {
      const next = new Set(current);
      for (const model of filteredModels) {
        if (checked) next.add(model.id);
        else next.delete(model.id);
      }
      return next;
    });
  };

  const handleRefresh = async (pool: ZcodePool) => {
    setAction({ kind: "refreshing", poolId: pool.id });
    setNotice(null);
    setActionError(null);
    setLastEvidence(null);
    try {
      const result = await refreshZcodePool(pool.id);
      const reloaded = await load({ silent: true });
      if (!reloaded) {
        setActionError("模型目录已更新，但列表回读失败，请点击右上角刷新。");
      } else {
        setNotice(result.message || `已更新「${pool.name}」的号池模型`);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "更新号池模型失败");
    } finally {
      setAction(null);
    }
  };

  const handleMap = async (pool: ZcodePool) => {
    const ids = new Set(selectedSet);
    const ordered = pool.models.filter((model) => ids.has(model.id)).map((model) => model.id);
    setAction({ kind: "mapping", poolId: pool.id });
    setNotice(null);
    setActionError(null);
    setLastEvidence(null);
    try {
      const result = await mapZcodePool(pool.id, ordered);
      setDrafts((current) => {
        const next = { ...current };
        delete next[pool.id];
        return next;
      });
      const reloaded = await load({ silent: true });
      const changeText = [
        result.added.length ? `新增 ${result.added.length}` : "",
        result.removed.length ? `移除 ${result.removed.length}` : "",
      ].filter(Boolean).join("，");
      setNotice(
        `已映射「${pool.name}」到 ZCode coding-hub：${changeText || "无数量变化"}，当前共 ${result.total} 个入口；已生成备份并热加载`
        + (reloaded ? "" : "（列表回读失败，请手动刷新）"),
      );
      setLastEvidence(
        `备份：${result.backup} · 日志校验：${result.logCheck.available ? `${result.logCheck.before} → ${result.logCheck.after} 条加载失败` : "今日无日志文件"}`,
      );
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "映射到 ZCode 失败");
    } finally {
      setAction(null);
    }
  };

  if (!snapshot && loading) {
    return (
      <section className="pool-models" aria-label="号池模型管理">
        <div className="pool-models-panel pm-empty-card">正在读取号池目录与 ZCode 配置…</div>
      </section>
    );
  }

  if (!snapshot) {
    return (
      <section className="pool-models" aria-label="号池模型管理">
        <div className="pool-models-panel pm-empty-card">
          <p className="pm-error" role="alert">{loadError ?? "加载号池目录失败"}</p>
          <button type="button" className="secondary" onClick={() => void load()}>重新加载</button>
        </div>
      </section>
    );
  }

  const busy = action !== null;
  const currentPoolBusy = action && action.poolId === selectedPool?.id ? action.kind : null;

  return (
    <section className="pool-models" aria-label="号池模型管理">
      <div className="pool-models-panel pm-overview">
        <div className="pm-overview-text">
          <h2>按号池管理 ZCode 模型</h2>
          <p>
            每个号池独立勾选要出现在 ZCode 的模型；可先更新号池的上游模型清单，再点击「映射到 ZCode」写入
            coding-hub 列表并热加载。映射只替换当前号池的贡献，其它号池与内置入口保持不变。
          </p>
          <code className="pm-config-path" title={snapshot.configPath}>{snapshot.configPath}</code>
        </div>
        <div className="pm-overview-stats" aria-label="模型目录摘要">
          <div><span>号池</span><strong>{totals.pools}</strong></div>
          <div><span>可用模型</span><strong>{totals.models}</strong></div>
          <div><span>ZCode 已映射</span><strong>{totals.mapped}</strong></div>
        </div>
        <div className="pm-overview-actions">
          <button
            type="button"
            className="secondary pm-refresh-all"
            disabled={busy || loading}
            onClick={() => void load()}
          >
            {loading ? "刷新中…" : "刷新目录"}
          </button>
        </div>
      </div>

      {loadError ? <p className="pm-error" role="alert">{loadError}（已保留上次快照）</p> : null}
      {snapshot.notes.length > 0 ? (
        <ul className="pm-notes">
          {snapshot.notes.map((note, index) => <li key={`${index}:${note}`}>{note}</li>)}
        </ul>
      ) : null}

      <div className="pm-layout">
        <aside className="pool-models-panel pm-pool-sidebar" aria-label="号池列表">
          <div className="pm-sidebar-head">
            <h3>号池</h3>
            <span className="pm-muted">{filteredPools.length} / {snapshot.pools.length}</span>
          </div>
          <input
            type="search"
            className="pm-search"
            placeholder="搜索号池或模型"
            value={poolQuery}
            onChange={(event) => setPoolQuery(event.target.value)}
            aria-label="搜索号池或模型"
          />
          <ul className="pm-pool-list">
            {filteredPools.map((pool) => {
              const active = pool.id === selectedPoolId;
              const selectedCount = drafts[pool.id] ? drafts[pool.id]!.length : pool.mappedCount;
              return (
                <li key={pool.id}>
                  <button
                    type="button"
                    className={`pm-pool-item${active ? " is-active" : ""}`}
                    onClick={() => choosePool(pool.id)}
                    aria-current={active ? "true" : undefined}
                  >
                    <span className="pm-pool-name">{pool.name}</span>
                    <span className="pm-pool-meta">
                      <span>{engineLabel(pool.engine)}</span>
                      <span className="pm-pool-id">{pool.provider}</span>
                    </span>
                    <span className="pm-pool-counts">
                      <span className="pm-count-pill is-mapped">已选 {selectedCount}</span>
                      <span className="pm-count-pill">共 {pool.modelCount}</span>
                    </span>
                  </button>
                </li>
              );
            })}
            {filteredPools.length === 0 ? <li className="pm-empty">没有匹配的号池</li> : null}
          </ul>
        </aside>

        <div className="pool-models-panel pm-detail">
          {!selectedPool ? (
            <p className="pm-empty">请选择左侧号池</p>
          ) : (
            <>
              <div className="pm-detail-head">
                <div className="pm-detail-title">
                  <div className="pm-title-row">
                    <h3>{selectedPool.name}</h3>
                    <span className="pm-engine-badge">{engineLabel(selectedPool.engine)}</span>
                  </div>
                  <div className="pm-detail-sub">
                    <code>{selectedPool.id}</code>
                    <span>· 共 {selectedPool.modelCount} 个模型，已映射 {initialSelected.size} 个</span>
                    {selectedPool.models.some((model) => !model.available) ? (
                      <span className="pm-warn-text">· 含已下线模型</span>
                    ) : null}
                  </div>
                </div>
                <div className="pm-detail-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || !selectedPool.canRefresh}
                    title={selectedPool.canRefresh ? "从上游重新拉取该号池的模型清单" : "平台内置入口没有上游号池，无需更新"}
                    onClick={() => void handleRefresh(selectedPool)}
                  >
                    {currentPoolBusy === "refreshing" ? "更新中…" : "更新号池模型"}
                  </button>
                  <button
                    type="button"
                    className="pm-primary"
                    disabled={busy || !pendingChanges.changed}
                    title={
                      pendingChanges.changed
                        ? `写入 ZCode coding-hub 列表（新增 ${pendingChanges.added.length}，移除 ${pendingChanges.removed.length}）`
                        : "当前号池的选择已与 ZCode 一致"
                    }
                    onClick={() => void handleMap(selectedPool)}
                  >
                    {currentPoolBusy === "mapping"
                      ? "映射中…"
                      : pendingChanges.changed
                        ? `映射到 ZCode（+${pendingChanges.added.length} / -${pendingChanges.removed.length}）`
                        : "已与 ZCode 同步"}
                  </button>
                </div>
              </div>

              {notice ? <p className="pm-success" role="status">{notice}</p> : null}
              {lastEvidence ? <p className="pm-evidence">{lastEvidence}</p> : null}
              {actionError ? <p className="pm-error" role="alert">{actionError}</p> : null}

              <div className="pm-model-toolbar">
                <input
                  type="search"
                  className="pm-search pm-model-search"
                  placeholder="筛选当前号池的模型"
                  value={modelQuery}
                  onChange={(event) => setModelQuery(event.target.value)}
                  aria-label="筛选当前号池的模型"
                />
                <div className="pm-model-toolbar-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy || filteredModels.length === 0}
                    onClick={() => setFiltered(selectedPool, !allFilteredChecked)}
                  >
                    {allFilteredChecked ? "取消当前筛选" : "全选当前筛选"}
                  </button>
                  <span className="pm-muted">
                    {filteredModels.length === selectedPool.models.length
                      ? `${selectedPool.models.length} 个模型`
                      : `${filteredModels.length} / ${selectedPool.models.length} 个模型`}
                  </span>
                </div>
              </div>

              <div className="pm-table-wrap" tabIndex={0} role="region" aria-label="号池模型清单">
                <table className="pm-table">
                  <thead>
                    <tr>
                      <th scope="col" className="pm-check-col"><span className="pm-sr-only">选择</span></th>
                      <th scope="col">模型 / ZCode ID</th>
                      <th scope="col">能力</th>
                      <th scope="col">状态</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredModels.map((model) => {
                      const checked = selectedSet.has(model.id);
                      const pendingAdded = checked && !model.mapped;
                      const pendingRemoved = !checked && model.mapped;
                      return (
                        <tr key={model.id} className={`${checked ? "is-checked" : ""}${model.available ? "" : " is-unavailable"}`}>
                          <td className="pm-check-col">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy}
                              onChange={(event) => toggleModel(selectedPool, model, event.target.checked)}
                              aria-label={`${checked ? "取消选择" : "选择"} ${model.id}（号池 ${selectedPool.name}）`}
                            />
                          </td>
                          <td className="pm-model-cell">
                            <code className="pm-model-id">{model.id}</code>
                            {model.name && model.name !== model.id ? <span className="pm-model-name">{model.name}</span> : null}
                            {!model.available ? (
                              <span className="pm-model-reason">{model.reason ?? "当前网关目录已不提供该模型"}</span>
                            ) : null}
                          </td>
                          <td className="pm-tags-cell">
                            <span className="pm-tag">{model.kind === "chat" || !model.kind ? "对话" : model.kind}</span>
                            {modelTags(model).filter((tag) => tag !== model.kind).map((tag) => (
                              <span className="pm-tag" key={tag}>{tag}</span>
                            ))}
                          </td>
                          <td className="pm-status-cell">
                            <span className={`pm-status${model.mapped ? " is-mapped" : ""}`}>
                              {model.mapped ? "ZCode 已映射" : "未映射"}
                            </span>
                            {!model.available ? <span className="pm-status is-stale">已下线</span> : null}
                            {pendingAdded ? <span className="pm-status is-pending">待新增</span> : null}
                            {pendingRemoved ? <span className="pm-status is-removing">待移除</span> : null}
                          </td>
                        </tr>
                      );
                    })}
                    {filteredModels.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="pm-empty">
                          {selectedPool.models.length === 0 ? "该号池当前没有模型，可尝试「更新号池模型」" : "没有匹配的模型"}
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>

              <div className="pm-footer">
                <div className="pm-plan-line">
                  {pendingChanges.changed ? (
                    <>
                      待映射变更：
                      <strong> +{pendingChanges.added.length}</strong>
                      <strong> -{pendingChanges.removed.length}</strong>
                    </>
                  ) : (
                    "当前号池的勾选与 ZCode coding-hub 列表一致"
                  )}
                </div>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || !pendingChanges.changed}
                  onClick={() =>
                    setSelection(selectedPool, () => new Set(initialSelected))
                  }
                >
                  撤销未映射修改
                </button>
              </div>
              <p className="pm-hint">
                勾选 = 该模型进入 ZCode coding-hub 列表；取消勾选 = 从列表移除（其它号池不受影响）。
                映射写入前会自动备份 provider_config.json，并以原子替换更新；写后校验失败会自动回滚。
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
