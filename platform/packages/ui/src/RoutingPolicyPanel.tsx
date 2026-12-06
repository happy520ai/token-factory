import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AccountRecord, type RoutingPolicySnapshot } from "./api.js";

const MODE_LABEL: Record<RoutingPolicySnapshot["mode"], string> = {
  expiry: "到期优先",
  spread: "轮询分摊",
  manual: "手动优先",
  idle: "未执行",
  error: "异常",
};

const MODE_HINT: Record<RoutingPolicySnapshot["mode"], string> = {
  expiry: "临期仍是首位：达到底线的账号按最早到期优先，普通账号保留回退",
  spread: "暂无可优先的临期账号：正常分摊，明显不达底线的账号保留回退",
  manual: "人工优先高于临期：优先账号对其支持的模型先被调用，账号不可用时仍自动回退",
  idle: "策略尚未执行",
  error: "最近一次执行失败，10 秒后重试",
};

/** 手动优先仅支持启用的 Agent2API 账号；其他引擎不支持，停用账号不可选。 */
export function preferredAccountEligibility(
  account: Pick<AccountRecord, "engine" | "enabled">,
): "eligible" | "unsupported" | "disabled" {
  if (account.engine !== "agent2api") return "unsupported";
  return account.enabled ? "eligible" : "disabled";
}

/** 选择器候选：仅启用的 Agent2API 账号。 */
export function eligiblePreferredAccounts(accounts: AccountRecord[]): AccountRecord[] {
  return accounts.filter((account) => preferredAccountEligibility(account) === "eligible");
}

/** 尚未成功读取账号列表时，不推断当前优先账号已停用或不可选。 */
export function preferredAccountMissing(
  accountId: string | null | undefined,
  eligible: Pick<AccountRecord, "engineId">[],
  accountsLoaded: boolean,
): boolean {
  return accountsLoaded && Boolean(accountId) && !eligible.some((account) => account.engineId === accountId);
}

/** 优先账号展示名（name（provider））；账号列表缺失时回退原始 ID。 */
export function preferredAccountLabel(
  accountId: string | null | undefined,
  accounts: AccountRecord[],
): string | null {
  if (!accountId) return null;
  const found = accounts.find((account) => account.engineId === accountId);
  return found ? `${found.name}（${found.provider}）` : accountId;
}

export function routingPolicyHint(snapshot: Pick<RoutingPolicySnapshot, "enabled" | "mode">): string {
  return snapshot.enabled ? MODE_HINT[snapshot.mode] : "自动执行已停用；手动操作仍会更新路由配置";
}

export function routingModelStrategyLabel(
  model: Pick<RoutingPolicySnapshot["models"][number], "strategy" | "preferredAccountId">,
): string {
  if (model.preferredAccountId) return "有序（手动优先，引擎校验可用性）";
  return model.strategy === "order" ? "有序（临期优先，底线约束）" : "轮询分摊";
}

export default function RoutingPolicyPanel() {
  const [state, setState] = useState<RoutingPolicySnapshot | null>(null);
  const [accounts, setAccounts] = useState<AccountRecord[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 选择器草稿；"" = 自动策略。 */
  const [selected, setSelected] = useState("");
  // 保存进行中丢弃轮询结果；保存落定后按版本丢弃开始得更早的轮询，防止覆盖保存结果。
  const savingRef = useRef(false);
  const saveVersionRef = useRef(0);
  // 用户改过选择但未保存时，轮询不得回写草稿。
  const dirtyRef = useRef(false);

  const syncSelected = useCallback((snapshot: RoutingPolicySnapshot) => {
    setSelected(snapshot.preferredAccountId ?? "");
    dirtyRef.current = false;
  }, []);

  const load = useCallback(async () => {
    const versionAtStart = saveVersionRef.current;
    try {
      const snapshot = await api.routingPolicy();
      if (savingRef.current || saveVersionRef.current !== versionAtStart) return;
      setState(snapshot);
      setError(null);
      if (!dirtyRef.current) syncSelected(snapshot);
    } catch (e) {
      if (savingRef.current) return;
      setError((e as Error).message);
    }
  }, [syncSelected]);

  const loadAccounts = useCallback(async () => {
    try {
      const result = await api.accounts();
      setAccounts(result.accounts);
      setAccountsLoaded(true);
    } catch {
      // 账号列表读取失败不打断快照展示，选择器沿用上次结果。
    }
  }, []);

  useEffect(() => {
    void load();
    void loadAccounts();
    const timer = setInterval(() => {
      void load();
      void loadAccounts();
    }, 15_000);
    return () => clearInterval(timer);
  }, [load, loadAccounts]);

  const run = async () => {
    setBusy(true);
    try {
      const snapshot = await api.runRoutingPolicy();
      if (savingRef.current) return;
      setState(snapshot);
      setError(null);
      if (!dirtyRef.current) syncSelected(snapshot);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const savePreferred = async (accountId: string | null) => {
    setSaving(true);
    savingRef.current = true;
    try {
      const snapshot = await api.preferRoutingAccount(accountId);
      setState(snapshot);
      setSaveError(null);
      setError(null);
      syncSelected(snapshot);
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      // 无论成败都作废保存期间在途的轮询：失败时服务端未变，成功时防旧快照覆盖。
      saveVersionRef.current += 1;
      savingRef.current = false;
      setSaving(false);
    }
  };

  const currentId = state?.preferredAccountId ?? null;
  const currentLabel = preferredAccountLabel(currentId, accounts);
  const eligible = eligiblePreferredAccounts(accounts);
  // 账号列表尚未返回时不判断停用；候选缺失时保留当前选项，避免 select 值落空。
  const currentMissing = Boolean(currentId) && !eligible.some((account) => account.engineId === currentId);
  const canApply = Boolean(selected) && selected !== (currentId ?? "") && !saving && !busy;

  return (
    <div className="panel">
      <h3>账号路由策略</h3>
      <p className="muted small">
        {state ? routingPolicyHint(state) : "读取中…"}
        {state ? ` · 到期窗口 ${state.expiryDays} 天` : ""}
      </p>
      {error ? <div className="notice error-text">读取失败：{error}</div> : null}
      {state ? (
        <>
          <div className="row wrap">
            <span className={`badge ${state.mode === "error" ? "failed" : "running"}`}>
              {state.enabled ? MODE_LABEL[state.mode] : "自动执行已停用"}
            </span>
            <span className="muted small">
              上次执行 {state.lastRunAt ? new Date(state.lastRunAt).toLocaleTimeString() : "—"}
              {" · "}
              {state.models.length} 个模型受管
            </span>
            <button
              className="secondary small"
              disabled={busy || saving}
              onClick={() => void run()}
            >
              {busy ? "执行中…" : "立即执行"}
            </button>
          </div>
          <div className="row wrap">
            <span className="muted small">优先账号</span>
            <select
              aria-label="手动优先账号"
              className="small"
              disabled={saving}
              value={selected}
              onChange={(event) => {
                setSelected(event.target.value);
                dirtyRef.current = true;
              }}
            >
              <option value="">自动策略（临期优先/轮询分摊）</option>
              {eligible.map((account) => (
                <option key={account.engineId} value={account.engineId}>
                  {account.name}（{account.provider}）
                </option>
              ))}
              {currentMissing && currentId ? (
                <option value={currentId} disabled>
                  {currentLabel}{preferredAccountMissing(currentId, eligible, accountsLoaded) ? "（当前不在可选列表）" : "（账号列表待确认）"}
                </option>
              ) : null}
            </select>
            <button
              className="secondary small"
              disabled={!canApply}
              onClick={() => void savePreferred(selected || null)}
            >
              {saving ? "保存中…" : "设为优先"}
            </button>
            {currentId ? (
              <button
                className="secondary small"
                disabled={saving || busy}
                onClick={() => void savePreferred(null)}
              >
                {saving ? "保存中…" : "取消优先"}
              </button>
            ) : null}
            {currentLabel ? <span className="muted small">当前优先：{currentLabel}</span> : null}
          </div>
          {saveError ? <div className="notice error-text">保存失败：{saveError}</div> : null}
          {state.lastError ? <div className="notice error-text">{state.lastError}</div> : null}
          {state.performance ? (
            <div className="notice small">
              自动排序以临期为首要依据，手动优先高于自动排序；近期 {Math.round(state.performance.windowMs / 3_600_000)} 小时内至少
              {state.performance.minSamples} 次有效调用才应用底线：成功率 ≥ {Math.round(state.performance.minSuccessRate * 100)}%
              {state.performance.maxFirstResponseMs > 0 ? `，首响应 ≤ ${state.performance.maxFirstResponseMs / 1000} 秒` : ""}
              {state.performance.minTokensPerSecond > 0 ? `，生成速度 ≥ ${state.performance.minTokensPerSecond} token/s` : ""}。
              样本不足保留临期优先，不标为已验证；这些指标不代表回答的语义质量。
              {state.performance.note ? ` ${state.performance.note}` : ""}
            </div>
          ) : null}
          {state.creditWarnings?.length ? (
            <details className="notice small">
              <summary>{state.creditWarnings.length} 个账号额度待确认（不认定耗尽，保留引擎回退）</summary>
              {state.creditWarnings.map((warning) => (
                <div key={warning.accountId}>{warning.accountName}：{warning.reason}</div>
              ))}
            </details>
          ) : null}
          {state.expiring.length ? (
            <div className="notice">
              临期账号：
              {state.expiring
                .map(
                  (account) =>
                    `${account.name}（${account.provider}，${new Date(account.expiresAt).toLocaleString()} 到期）`,
                )
                .join("；")}
            </div>
          ) : null}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>模型</th>
                  <th>策略</th>
                  <th>承载</th>
                  <th>临期优先</th>
                  <th>未获优先</th>
                  <th>观测依据</th>
                  <th>被排除</th>
                </tr>
              </thead>
              <tbody>
                {state.models.map((model) => (
                  <tr key={model.model}>
                    <td>{model.model}</td>
                    <td>
                      {routingModelStrategyLabel(model)}
                      {model.preferredAccountId ? (
                        <div className="muted small">
                          手动优先 · {preferredAccountLabel(model.preferredAccountId, accounts)}
                        </div>
                      ) : null}
                    </td>
                    <td className="muted small">{model.providers.join(" / ")}</td>
                    <td>{model.expiring || "—"}</td>
                    <td>{model.guarded || "—"}</td>
                    <td className="small">
                      {model.assessments?.length ? (
                        <details>
                          <summary>{model.unverified ?? 0} 个待验证 · 查看依据</summary>
                          {model.assessments.map((assessment) => (
                            <div key={assessment.accountId}>
                              <strong>{assessment.accountName}</strong>：
                              {assessment.state === "pass" ? "达到底线" : assessment.state === "degraded" ? "低于底线，保留回退" : "待验证"}
                              {` · ${assessment.samples} 次有效调用`}
                              {assessment.successRate !== null ? ` · 成功率 ${(assessment.successRate * 100).toFixed(0)}%` : ""}
                              {assessment.avgFirstResponseMs !== null ? ` · 首响应 ${(assessment.avgFirstResponseMs / 1000).toFixed(1)} 秒` : ""}
                              {assessment.tokensPerSecond !== null ? ` · ${assessment.tokensPerSecond.toFixed(1)} token/s` : ""}
                              {assessment.reasons.length ? `（${assessment.reasons.join("；")}）` : ""}
                            </div>
                          ))}
                        </details>
                      ) : "—"}
                    </td>
                    <td>{model.excluded || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </div>
  );
}
