import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchAccountModels,
  resetAccountModelMapping,
  testAccountModel,
  updatePublication,
  updateAccountModelSettings,
  type AccountModelsResponse,
} from "./account-models-api.js";
import {
  buildAccountRows,
  catalogEvidence,
  checkboxInteractive,
  mappingGatewayName,
  mappingSummary,
  disablingConfirmText,
  filterAccountModels,
  focusCatalogId,
  paginateAccountModels,
  planForAccount,
  probeMeta,
  probeStatus,
  publishedStatus,
  rowScope,
  runSerial,
  scopeLabel,
  targetEnabled,
  totalPages,
  type AccountModelRow,
  type DraftOverrides,
  type MappingSummary,
} from "./account-models-helper.js";
import type { WorkBoardCatalogAccount } from "./api.js";
import { subscribeVisibleRefresh } from "./visible-refresh.js";
import "./account-models.css";

export interface FocusAccount {
  engine: string;
  id: string;
}

interface AccountModelsPanelProps {
  /** 从账号行聚焦：Magpie 的 id 去掉 magpie: 前缀，catalog.id 为 magpie:<engineId>。 */
  focusAccount?: FocusAccount | null;
}

type BusyState =
  | { kind: "loading" }
  | { kind: "saving"; index: number; total: number }
  | { kind: "testing"; model: string }
  | { kind: "resetting"; model: string }
  | null;

interface ItemError {
  model: string;
  error: string;
}

export function AccountModelsPanel({ focusAccount = null }: AccountModelsPanelProps) {
  const [snapshot, setSnapshot] = useState<AccountModelsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [accountQuery, setAccountQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState("");
  const [drafts, setDrafts] = useState<DraftOverrides>(() => new Map());
  const [busy, setBusy] = useState<BusyState>(null);
  const [itemErrors, setItemErrors] = useState<ItemError[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [managedOnly, setManagedOnly] = useState(false);
  const loadingRef = useRef(false);
  /** 最近一次开关写入完成的时间：早于它发出的读取不能把开关拨回旧值。 */
  const settingsWrittenAt = useRef(0);

  const load = useCallback(async (options: { silent?: boolean } = {}) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    const startedAt = Date.now();
    // 静默补读不转圈：回到页面/定时同步时界面不闪「刷新中…」。
    if (!options.silent) setBusy({ kind: "loading" });
    try {
      const data = await fetchAccountModels();
      setSnapshot(data);
      if (startedAt >= settingsWrittenAt.current) setManagedOnly(data.managedOnly);
      setLoadError(null);
      setSelectedId((current) => current ?? data.catalog.accounts[0]?.id ?? null);
    } catch (error) {
      // 自动补读失败保持安静（保留上次快照）；手动刷新要把原因显示出来。
      if (!options.silent) setLoadError(error instanceof Error ? error.message : "加载失败");
    } finally {
      loadingRef.current = false;
      setBusy((current) => (current?.kind === "loading" ? null : current));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 自动同步：回到页面立即补读，可见期间每 60 秒补读一次。开关或发布状态在
  // 别处（另一个标签页、另一位管理员、脚本调接口）变了，停在这个页面也能看到。
  useEffect(
    () => subscribeVisibleRefresh(() => load({ silent: true }), { intervalMs: 60_000 }),
    [load],
  );

  // 从账号行聚焦：滚动到面板并选中对应账号（Magpie catalog.id=magpie:<engineId>）。
  const focusedAccountId = useMemo(
    () => (focusAccount ? focusCatalogId(focusAccount.engine, focusAccount.id) : null),
    [focusAccount],
  );
  useEffect(() => {
    if (!focusAccount) return;
    document.getElementById("account-models-panel")?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }, [focusAccount]);

  // 目录到达后选中聚焦账号；账号不在目录中时保留当前选择。
  useEffect(() => {
    if (!focusedAccountId || !snapshot) return;
    if (snapshot.catalog.accounts.some((account) => account.id === focusedAccountId)) {
      setSelectedId(focusedAccountId);
    }
  }, [focusedAccountId, snapshot]);

  const filteredAccounts = useMemo(() => {
    const accounts = snapshot?.catalog.accounts ?? [];
    const q = accountQuery.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter(
      (account) =>
        account.name.toLowerCase().includes(q) ||
        account.provider.toLowerCase().includes(q) ||
        account.id.toLowerCase().includes(q),
    );
  }, [snapshot, accountQuery]);

  const selectedAccount = useMemo<WorkBoardCatalogAccount | null>(() => {
    const accounts = snapshot?.catalog.accounts ?? [];
    return accounts.find((account) => account.id === selectedId) ?? null;
  }, [snapshot, selectedId]);

  // 草稿按账号隔离：key = `${accountId}::${model}`，避免相同 model 跨账号串联。
  const accountDrafts = useMemo<DraftOverrides>(() => {
    const overrides = new Map<string, boolean>();
    if (!selectedAccount) return overrides;
    const prefix = `${selectedAccount.id}::`;
    for (const [key, value] of drafts) {
      if (key.startsWith(prefix)) overrides.set(key.slice(prefix.length), value);
    }
    return overrides;
  }, [drafts, selectedAccount]);

  const accountRows = useMemo(() => {
    if (!selectedAccount) return [];
    return buildAccountRows(selectedAccount, snapshot?.publications ?? []);
  }, [selectedAccount, snapshot]);

  const modelFiltered = useMemo(() => filterAccountModels(accountRows, modelQuery), [
    accountRows,
    modelQuery,
  ]);
  const pageCount = totalPages(modelFiltered.length);
  const visibleRows = paginateAccountModels(modelFiltered, Math.min(page, pageCount));
  const plan = useMemo(() => planForAccount(accountRows, accountDrafts), [accountRows, accountDrafts]);
  const pendingCount = plan.items.length;
  // 目录读取时的降级说明（例如引擎路由目录仍在加载）必须让用户看见。
  const notes = useMemo(() => snapshot?.notes ?? [], [snapshot]);
  // 「全选/清除」只针对可操作的行（停用账号下未发布的行不能改目标态）。
  const selectableRows = useMemo(
    () => modelFiltered.filter((row) => checkboxInteractive(row)),
    [modelFiltered],
  );
  const allFilteredChecked =
    selectableRows.length > 0 && selectableRows.every((row) => targetEnabled(row, accountDrafts));

  const setDraft = useCallback(
    (model: string, enabled: boolean) => {
      if (!selectedAccount) return;
      setDrafts((current) => {
        const next = new Map(current);
        next.set(`${selectedAccount.id}::${model}`, enabled);
        return next;
      });
    },
    [selectedAccount],
  );

  const setDraftMany = useCallback(
    (models: string[], enabled: boolean) => {
      if (!selectedAccount) return;
      const prefix = `${selectedAccount.id}::`;
      setDrafts((current) => {
        const next = new Map(current);
        for (const model of models) next.set(`${prefix}${model}`, enabled);
        return next;
      });
    },
    [selectedAccount],
  );

  const handleSingleTest = useCallback(
    async (row: AccountModelRow) => {
      if (!selectedAccount) return;
      // 后端 lookupAccount 按完整 catalog.id（含 magpie: 前缀）查找，原样发送。
      setBusy({ kind: "testing", model: row.model });
      setItemErrors([]);
      try {
        const probe = await testAccountModel({
          engine: selectedAccount.engine,
          accountId: selectedAccount.id,
          model: row.model,
        });
        // 后端 /test 会写入 Publication tombstone 记录 lastProbe；
        // 无论有无既有 publication，统一回读快照显示实测结果，保持不会自动发布。
        void load();
        setNotice(
          probe.ok
            ? `「${row.model}」实测成功（${probe.ms}ms${probe.status ? `，HTTP ${probe.status}` : ""}）`
            : `「${row.model}」实测失败：${probe.message || "未知错误"}`,
        );
      } catch (error) {
        setItemErrors((current) => [
          ...current,
          { model: row.model, error: error instanceof Error ? error.message : "测试失败" },
        ]);
      } finally {
        setBusy(null);
      }
    },
    [selectedAccount],
  );

  const handleSave = useCallback(async () => {
    if (!selectedAccount || plan.items.length === 0) return;
    // 后端 lookupAccount 按完整 catalog.id（含 magpie: 前缀）查找，原样发送。
    const accountId = selectedAccount.id;
    const confirmation = [
      plan.enabling > 0
        ? `将对 ${plan.enabling} 个账号逐个发起真实短推理测试（每项 2 次：先测这个账号，再把它加进映射后用原模型名真实转发一次），消耗上游额度；两步都通过才会加入映射。Agent2API 每项约 1-2 分钟。`
        : "",
      // 托管模式下第一条映射是个分水岭：它一落库，其余没勾选的模型就全部被拒绝。
      managedOnly && plan.enabling > 0 && !snapshot?.publications.some((publication) => publication.enabled)
        ? "注意：托管目录已开启，这是第一条映射。保存后网关只放行勾选过的模型，其余模型（包括别的会话正在用的）都会被拒绝。"
        : "",
      plan.disabling > 0 ? disablingConfirmText(plan.disabling) : "",
    ].filter(Boolean).join("\n\n");
    if (confirmation && !window.confirm(`${confirmation}\n\n继续？`)) return;
    setItemErrors([]);
    setBusy({ kind: "saving", index: 0, total: plan.items.length });
    try {
      // 串行逐项处理：enable 后端自动先定向实测再发布，HTTP 200 仍可能 ok:false。
      const results = await runSerial(
        plan.items,
        async (item) => {
          const result = await updatePublication({
            engine: selectedAccount.engine,
            accountId,
            model: item.model,
            enabled: item.enabled,
          });
          if (!result.ok) throw new Error(result.error || "保存失败");
          return result;
        },
        (index, total) => setBusy({ kind: "saving", index, total }),
      );
      // 成功项的草稿及时清掉；失败项保留草稿，方便对照原因后重试。
      const succeeded = new Set(
        results.filter((entry) => entry.ok).map((entry) => entry.item.model),
      );
      const failed = results.filter((entry) => !entry.ok);
      const prefix = `${selectedAccount.id}::`;
      setDrafts((current) => {
        if (succeeded.size === 0) return current;
        const next = new Map(current);
        for (const model of succeeded) next.delete(`${prefix}${model}`);
        return next;
      });
      // 成败都回读：状态列要显示后端刚记下的实测结果（含真实转发失败的原因）。
      void load();
      if (failed.length > 0) {
        // 失败保留草稿并逐项列错误，不误标成功。
        setItemErrors(
          failed.map((entry) => ({
            model: entry.item.model,
            error: entry.error ?? "保存失败",
          })),
        );
        setNotice(
          `${failed.length} 项保存失败，草稿已保留${succeeded.size > 0 ? `（另 ${succeeded.size} 项已生效）` : ""}`,
        );
      } else {
        setItemErrors([]);
        setNotice(`已验证并保存 ${results.length} 项（网关上用原模型名调用）`);
      }
    } finally {
      // 无论成败都要解锁保存按钮（回读若在进行中则保留它的 loading 态）。
      setBusy((current) => (current?.kind === "saving" ? null : current));
    }
  }, [load, plan, selectedAccount, managedOnly, snapshot]);

  // 模型被全部取消勾选后停在「已撤下」（原名 403）。恢复自动 = 清掉它的映射记录，
  // 网关回到引擎自己的调度；这是把一个模型「交还给引擎」的唯一入口。
  const handleReset = useCallback(
    async (row: AccountModelRow, mapping: MappingSummary) => {
      if (!selectedAccount) return;
      const gatewayName = mappingGatewayName(selectedAccount.engine, row.model);
      const confirmation = [
        `把「${gatewayName}」的映射记录清掉，网关恢复由引擎自动调度这个模型，不再限定账号。`,
        managedOnly ? "托管目录已开启：恢复后这个模型不在白名单里（会被拒绝），需要时重新勾选账号。" : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (!window.confirm(`${confirmation}\n\n继续？`)) return;
      setBusy({ kind: "resetting", model: row.model });
      try {
        const result = await resetAccountModelMapping({ engine: selectedAccount.engine, model: row.model });
        if (!result.ok) {
          setNotice(result.error || "恢复自动失败");
          return;
        }
        // 这个模型的勾选记录全没了，别的账号页里它的草稿也一并作废。
        setDrafts((current) => {
          const next = new Map(current);
          for (const key of [...next.keys()]) {
            if (key.endsWith(`::${row.model}`)) next.delete(key);
          }
          return next;
        });
        setItemErrors((current) =>
          current.filter((entry) => entry.model.toLowerCase() !== row.model.toLowerCase()),
        );
        setPage(1);
        void load();
        setNotice(
          `「${gatewayName}」已恢复自动调度${result.removed > 0 ? `（清掉 ${result.removed} 条映射记录）` : ""}`,
        );
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "恢复自动失败");
      } finally {
        setBusy((current) => (current?.kind === "resetting" ? null : current));
      }
    },
    [load, managedOnly, selectedAccount],
  );

  const handleToggleManagedOnly = useCallback(
    async (next: boolean) => {
      try {
        const result = await updateAccountModelSettings(next);
        settingsWrittenAt.current = Date.now();
        setManagedOnly(result.managedOnly);
        setNotice(
          next
            ? "已开启托管目录：勾选第一个模型后，网关只列出并放行勾选过的模型"
            : "已关闭托管目录：恢复原有自动目录（勾选仍决定各模型由哪些账号服务）",
        );
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "切换失败");
      }
    },
    [],
  );

  const copyGatewayName = useCallback(async (name: string) => {
    if (!name) return;
    try {
      await navigator.clipboard.writeText(name);
      setNotice(`网关名「${name}」已复制`);
    } catch {
      setNotice("复制失败，请手动选择");
    }
  }, []);

  return (
    <section id="account-models-panel" className="account-models" aria-label="账号模型管理">
      <div className="am-toolbar">
        <div className="am-toolbar-text">
          <h3 className="am-title">账号模型映射</h3>
          <p className="am-hint">
            选账号 → 勾选模型 → 验证并保存。勾选 = 这个账号加入该模型的映射：网关上保留原模型名，只由勾选的账号服务；把某模型的账号全部取消 = 从网关撤下它。
          </p>
        </div>
        <div className="am-toolbar-actions">
          <button
            type="button"
            className="am-refresh"
            onClick={() => void load()}
            disabled={busy?.kind === "loading"}
          >
            {busy?.kind === "loading" ? "刷新中…" : loadError ? "重新加载" : "刷新目录"}
          </button>
          <label className="am-managed">
            <input
              type="checkbox"
              checked={managedOnly}
              onChange={(event) => {
                const next = event.target.checked;
                // 切换前 confirm：开启后仅放行勾选过的模型；默认后端 false。
                if (
                  window.confirm(
                    next
                      ? "开启托管目录后，网关只列出并放行勾选过的模型（勾选第一个模型起生效，其余模型会被拒绝），确定继续？"
                      : "关闭托管目录将恢复原有自动目录，确定继续？",
                  )
                ) {
                  void handleToggleManagedOnly(next);
                } else {
                  event.target.checked = managedOnly;
                }
              }}
            />
            托管目录（仅放行勾选过的模型）
          </label>
        </div>
      </div>

      {loadError ? (
        <p className="am-error" role="alert">
          {loadError}（已保留上次快照）
        </p>
      ) : null}
      {notes.length > 0 ? (
        <ul className="am-notes">
          {notes.map((note, index) => (
            <li key={`${index}:${note}`}>{note}</li>
          ))}
        </ul>
      ) : null}

      <div className="am-body">
        <div className="am-accounts">
          <input
            type="search"
            className="am-search"
            placeholder="搜索账号"
            value={accountQuery}
            onChange={(event) => setAccountQuery(event.target.value)}
            aria-label="搜索账号"
          />
          <ul className="am-account-list">
            {filteredAccounts.slice(0, 60).map((account) => (
              <li key={account.id}>
                <button
                  type="button"
                  className={`am-account ${account.id === selectedId ? "is-selected" : ""} ${account.enabled ? "" : "is-disabled"}`}
                  onClick={() => setSelectedId(account.id)}
                >
                  <span className="am-account-name">{account.name}</span>
                  <span className="am-account-meta">
                    {account.provider} · {scopeLabel(account.scope)}
                    {!account.enabled ? " · 已停用" : ""}
                  </span>
                </button>
              </li>
            ))}
            {filteredAccounts.length === 0 ? (
              <li className="am-empty">无匹配账号</li>
            ) : null}
          </ul>
          {filteredAccounts.length > 60 ? (
            <p className="am-hint">账号较多，仅显示前 60 个，请细化搜索。</p>
          ) : null}
        </div>

        <div className="am-models">
          {!selectedAccount ? (
            <p className="am-empty">请选择左侧账号</p>
          ) : (
            <>
              <div className="am-model-head">
                <div className="am-model-title">
                  <h3 className="am-title">{selectedAccount.name} · 模型清单</h3>
                  <span className="am-muted">
                    {scopeLabel(selectedAccount.scope)} · 共 {accountRows.length} 个模型
                  </span>
                </div>
                <div className="am-model-tools">
                  <input
                    type="search"
                    className="am-search am-model-search"
                    placeholder="搜索模型"
                    value={modelQuery}
                    onChange={(event) => {
                      setModelQuery(event.target.value);
                      setPage(1);
                    }}
                    aria-label="搜索模型"
                  />
                  <button
                    type="button"
                    className="am-link"
                    disabled={selectableRows.length === 0}
                    onClick={() => setDraftMany(selectableRows.map((row) => row.model), !allFilteredChecked)}
                  >
                    {allFilteredChecked ? "清除当前筛选" : "全选当前筛选"}
                  </button>
                </div>
              </div>
              <div className="am-table-wrap" tabIndex={0} role="region" aria-label="模型清单表格">
                <table className="am-table">
                  <thead>
                    <tr>
                      <th scope="col" className="am-check-col">
                        <span className="am-sr-only">加入映射</span>
                      </th>
                      <th scope="col">模型</th>
                      <th scope="col">状态</th>
                      <th scope="col">网关模型名</th>
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((row) => {
                      const status = probeStatus(row);
                      const mapping = mappingSummary(snapshot?.publications ?? [], selectedAccount.engine, row.model);
                      const published = publishedStatus(row, mapping);
                      const meta = probeMeta(row);
                      const checked = targetEnabled(row, accountDrafts);
                      const interactive = checkboxInteractive(row);
                      const gatewayName = mappingGatewayName(selectedAccount.engine, row.model);
                      const evidence = catalogEvidence(row);
                      return (
                        <tr
                          key={row.model}
                          className={`am-row ${published.cls} ${row.registryOnly ? "is-registry-only" : ""}`}
                        >
                          <td className="am-check-col">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!interactive}
                              onChange={(event) => setDraft(row.model, event.target.checked)}
                              aria-label={`把 ${row.model} 加入映射（由 ${selectedAccount.name} 服务）`}
                            />
                          </td>
                          <td className="am-model-cell">
                            <span className="am-model-id">{row.model}</span>
                            <span className="am-model-sub">
                              {row.name !== row.model ? (
                                <span className="am-model-name">{row.name}</span>
                              ) : null}
                              {row.ownModel ? (
                                <span className="am-model-name" title="这家提供商内部用的是这个名字，映射按它建路由">
                                  提供商内名字 {row.ownModel}
                                </span>
                              ) : null}
                              {evidence ? (
                                <span
                                  className={`am-unavailable${evidence.ok ? " am-verified" : ""}`}
                                  title={
                                    [
                                      evidence.title,
                                      row.registryOnly
                                        ? `生效范围：${scopeLabel(rowScope(row, selectedAccount.scope))}`
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(" ") || undefined
                                  }
                                >
                                  {evidence.label}
                                </span>
                              ) : null}
                            </span>
                          </td>
                          <td className="am-status">
                            <span className="am-badges">
                              <span className={`am-badge am-badge-${published.cls}`}>{published.label}</span>
                              <span className={`am-badge am-badge-${status.cls}`}>
                                {status.cls === "pending" ? "未实测" : `实测${status.label}`}
                              </span>
                            </span>
                            {mapping.accounts > 0 ? (
                              <span className="am-meta">映射里共 {mapping.accounts} 个账号在服务</span>
                            ) : null}
                            {meta.time ? (
                              <span className="am-meta">
                                {meta.time}
                                {meta.ms !== null ? ` · ${meta.ms}ms` : ""}
                              </span>
                            ) : null}
                            {meta.error ? <span className="am-error-text">{meta.error}</span> : null}
                          </td>
                          <td className="am-gateway">
                            <button
                              type="button"
                              className="am-copy"
                              onClick={() => void copyGatewayName(gatewayName)}
                              title="复制网关模型名（映射保留原模型名）"
                            >
                              {gatewayName}
                            </button>
                          </td>
                          <td className="am-actions">
                            <button
                              type="button"
                              className="am-link"
                              disabled={
                                busy?.kind === "testing" ||
                                busy?.kind === "saving" ||
                                busy?.kind === "resetting"
                              }
                              onClick={() => void handleSingleTest(row)}
                            >
                              {busy?.kind === "testing" && busy.model === row.model
                                ? "测试中…"
                                : "定向测试"}
                            </button>
                            {mapping.state === "withdrawn" ? (
                              <button
                                type="button"
                                className="am-link am-reset"
                                disabled={
                                  busy?.kind === "testing" ||
                                  busy?.kind === "saving" ||
                                  busy?.kind === "resetting"
                                }
                                onClick={() => void handleReset(row, mapping)}
                                title="清掉这个模型的映射记录，网关恢复由引擎自动调度（不再限定账号）"
                              >
                                {busy?.kind === "resetting" && busy.model === row.model ? "恢复中…" : "恢复自动"}
                              </button>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                    {modelFiltered.length === 0 ? (
                      <tr>
                        <td className="am-empty" colSpan={5}>
                          无匹配模型
                        </td>
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              {pageCount > 1 ? (
                <nav className="am-pager" aria-label="模型分页">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((current) => Math.max(1, current - 1))}
                  >
                    上一页
                  </button>
                  <span className="am-page-info">
                    第 {page} / {pageCount} 页（共 {modelFiltered.length} 条）
                  </span>
                  <button
                    type="button"
                    disabled={page >= pageCount}
                    onClick={() => setPage((current) => Math.min(pageCount, current + 1))}
                  >
                    下一页
                  </button>
                </nav>
              ) : null}
              {itemErrors.length > 0 ? (
                <ul className="am-item-errors" role="alert">
                  {itemErrors.map((entry) => (
                    <li key={entry.model}>
                      <span className="am-model-id">{entry.model}</span>: {entry.error}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="am-save-bar">
                <span className="am-plan">
                  {plan.disabling > 0 ? `${plan.disabling} 项待移出 · ` : ""}
                  {plan.enabling > 0 ? `${plan.enabling} 项待加入` : pendingCount === 0 ? "无待保存变更" : ""}
                </span>
                <button
                  type="button"
                  className="am-primary"
                  disabled={
                    pendingCount === 0 ||
                    busy?.kind === "saving" ||
                    busy?.kind === "resetting"
                  }
                  onClick={() => void handleSave()}
                >
                  {busy?.kind === "saving"
                    ? `验证并保存中 ${busy.index}/${busy.total}（未完成项不计入）`
                    : `验证并保存（${pendingCount} 项）`}
                </button>
              </div>
              <p className="am-hint">
                勾选=把这个账号加入该模型的映射；网关上用原模型名，只由勾选的账号服务，同一模型可以勾选多个提供商的多个账号。
                取消勾选=移出；某模型的账号被全部移出，网关上这个名字就会被撤下。
                每项勾选都会发 2 次真实短推理：先测这个账号，再把它加进映射后用原模型名真实转发一次（走引擎限制器），
                两步都通过才加入，不通过自动回滚；Agent2API 每改一次映射引擎要重建路由目录，每项约 1-2 分钟，期间请勿关闭页面。
              </p>
            </>
          )}
        </div>
      </div>

      <p className="am-notice" role="status" aria-live="polite">
        {notice ?? ""}
      </p>
    </section>
  );
}

export default AccountModelsPanel;
