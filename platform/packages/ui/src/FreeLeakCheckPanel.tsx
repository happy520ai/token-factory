import { useCallback, useEffect, useRef, useState } from "react";
import { LatestRequestGate } from "./latest-request.js";
import {
  countPasswordSuffixMatches,
  freeLeakCheckQuery,
  freeLeakCheckStatus,
  freeLeakPasswordRange,
  sha1HexUpper,
  type FreeLeakCheckStatus,
  type FreeLeakPasswordResult,
  type FreeLeakProviderId,
  type FreeLeakQueryResult,
  type FreeLeakSourceState,
} from "./free-leak-check-api.js";

type OnlineMode = "email" | "password";

const SOURCE_STATE_LABELS: Record<FreeLeakSourceState, string> = {
  matched: "命中",
  "not-found": "未命中",
  error: "异常",
};

/** LeakCheck 官方要求的强制署名（链接文本与 URL 均按官方要求原样展示）。 */
const LEAKCHECK_ATTRIBUTION = { text: "Powered by LeakCheck", href: "https://leakcheck.io" };

interface PasswordTaskValue {
  response: FreeLeakPasswordResult;
  prefix: string;
  suffix: string;
}

interface PasswordOutcome {
  checkedAt: string;
  prefix: string;
  count: number;
}

/**
 * 在线免费泄漏查询面板——与本地库模式「泄漏查询（本地库）」面板相互独立。
 *
 * 隐私与授权红线（面板层保证）：
 * - 所有勾选默认不勾选；必须同时勾选「自查授权」与「外部传输同意」才能提交，
 *   且两者在模式 / 来源 / 查询内容变化或清空时一并重置；
 * - 各来源的披露文本与官方出站文档链接在提交前原样展示（含「上游会知晓请求来源 IP」等），
 *   LeakCheck 展示官方要求的 "Powered by LeakCheck" 署名链接；
 * - 邮箱查询：逐来源 opt-in（默认不勾选）；被服务端停用的来源不可勾选、也不会出现在请求里，
 *   本面板不启用、不绕过停用来源，也不提供任何付费密钥；
 * - 密码检查：只在浏览器内用 WebCrypto 计算 SHA-1（UTF-8），仅把前 5 位十六进制前缀发给
 *   服务端；明文 / 完整哈希 / 后缀不进 URL、存储、日志，提交与清空后立即从内存清除；
 *   输入过程中不做任何实时校验；
 * - 结果区分「命中 / 未命中 / 异常 / 不完整」；checkedAt 是查询发起时间而非数据更新时间；
 *   无实时与完整性承诺，查不到 ≠ 安全。
 *
 * 并发与生命周期：status / query / password 各走一个 LatestRequestGate；
 * 模式、来源、内容变化或清空时 epoch 前移并用同 epoch 的空任务顶替在途请求
 * （旧 fetch 被 abort，迟到响应按 epoch 丢弃）；卸载时 dispose() 全部静默。
 */
export default function FreeLeakCheckPanel() {
  const [status, setStatus] = useState<FreeLeakCheckStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [mode, setMode] = useState<OnlineMode>("email");
  const [q, setQ] = useState("");
  const [selectedProviders, setSelectedProviders] = useState<FreeLeakProviderId[]>([]);
  const [authorized, setAuthorized] = useState(false);
  const [externalConsent, setExternalConsent] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyPassword, setBusyPassword] = useState(false);
  const [result, setResult] = useState<FreeLeakQueryResult | null>(null);
  const [passwordResult, setPasswordResult] = useState<PasswordOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mounted = useRef(false);
  // 查询意图代次：模式 / 来源 / 内容 / 清空每次变化都会前移；旧 epoch 的响应一律丢弃。
  const epochRef = useRef(0);

  const statusGateRef = useRef<LatestRequestGate<FreeLeakCheckStatus> | null>(null);
  if (statusGateRef.current === null) {
    statusGateRef.current = new LatestRequestGate<FreeLeakCheckStatus>({
      onSuccess: (value) => {
        if (mounted.current) {
          setStatus(value);
          setStatusError(null);
        }
      },
      onError: (err) => {
        if (mounted.current) setStatusError((err as Error).message);
      },
      onLoading: (loading) => {
        if (mounted.current) setStatusLoading(loading);
      },
    });
  }
  const statusGate = statusGateRef.current;

  // key 形如 `query:${epoch}` / `password:${epoch}`；回调先核对 epoch，改动 / 清空后旧响应不落地。
  const isCurrentEpochKey = useCallback(
    (key: string) => key.slice(key.lastIndexOf(":") + 1) === String(epochRef.current),
    [],
  );

  const queryGateRef = useRef<LatestRequestGate<FreeLeakQueryResult> | null>(null);
  if (queryGateRef.current === null) {
    queryGateRef.current = new LatestRequestGate<FreeLeakQueryResult>({
      onSuccess: (value, key) => {
        if (mounted.current && value && isCurrentEpochKey(key)) {
          setResult(value);
          setError(null);
        }
      },
      onError: (err, key) => {
        if (mounted.current && isCurrentEpochKey(key)) setError((err as Error).message);
      },
      onLoading: (loading, key) => {
        if (mounted.current && isCurrentEpochKey(key)) setBusy(loading);
      },
    });
  }
  const queryGate = queryGateRef.current;

  const passwordGateRef = useRef<LatestRequestGate<PasswordTaskValue> | null>(null);
  if (passwordGateRef.current === null) {
    passwordGateRef.current = new LatestRequestGate<PasswordTaskValue>({
      onSuccess: (value, key) => {
        if (mounted.current && value && isCurrentEpochKey(key)) {
          // 后缀只在这个闭包里与返回区间比对，完整哈希不进入任何 state。
          const count = countPasswordSuffixMatches(value.response.range, value.suffix);
          setPasswordResult({ checkedAt: value.response.checkedAt, prefix: value.prefix, count });
          setError(null);
        }
      },
      onError: (err, key) => {
        if (mounted.current && isCurrentEpochKey(key)) setError((err as Error).message);
      },
      onLoading: (loading, key) => {
        if (mounted.current && isCurrentEpochKey(key)) setBusyPassword(loading);
      },
    });
  }
  const passwordGate = passwordGateRef.current;

  const loadStatus = useCallback(
    () => statusGate.run("status", (signal) => freeLeakCheckStatus(signal)),
    [statusGate],
  );

  useEffect(() => {
    mounted.current = true;
    void loadStatus();
    return () => {
      mounted.current = false;
      statusGate.dispose();
      queryGate.dispose();
      passwordGate.dispose();
    };
  }, [loadStatus, statusGate, queryGate, passwordGate]);

  /**
   * 变更 / 清空时调用：epoch 前移使在途响应失效，并用「立即完成且返回 undefined 的空任务」
   * 顶替在途请求——LatestRequestGate 会因此 abort 旧 fetch；其 onSuccess(undefined) 被
   * 空值守卫丢弃，loading 在同一微任务内归零。卸载则走 dispose()。
   */
  const cancelPending = useCallback(() => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    void queryGate.run(`query:${epoch}`, async () => undefined as unknown as FreeLeakQueryResult);
    void passwordGate.run(`password:${epoch}`, async () => undefined as unknown as PasswordTaskValue);
  }, [queryGate, passwordGate]);

  /** 重置结果 / 错误 / 授权与外部传输同意（授权类勾选随任何变更一并撤销）。 */
  const resetConsentAndResults = useCallback(() => {
    setResult(null);
    setPasswordResult(null);
    setError(null);
    setAuthorized(false);
    setExternalConsent(false);
  }, []);

  const onModeChange = (next: OnlineMode) => {
    if (next === mode) return;
    cancelPending();
    setMode(next);
    resetConsentAndResults();
    // 离开密码模式立即清除明文，避免密码滞留在内存里。
    if (next !== "password") setPassword("");
  };

  const onEmailChange = (value: string) => {
    cancelPending();
    setQ(value);
    resetConsentAndResults();
  };

  const toggleProvider = (id: FreeLeakProviderId) => {
    cancelPending();
    setSelectedProviders((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
    resetConsentAndResults();
  };

  const onPasswordChange = (value: string) => {
    cancelPending();
    setPassword(value);
    resetConsentAndResults();
  };

  const clearAll = () => {
    cancelPending();
    setQ("");
    setPassword("");
    setSelectedProviders([]);
    resetConsentAndResults();
  };

  const submitEmail = () => {
    const trimmed = q.trim();
    if (!trimmed || !authorized || !externalConsent || busy) return;
    // 只发送「已启用且被用户显式勾选」的来源；停用来源绝不进入请求。
    const providers = (status?.providers ?? [])
      .filter((provider) => provider.enabled && selectedProviders.includes(provider.id))
      .map((provider) => provider.id);
    if (providers.length === 0) return;
    setError(null);
    const epoch = epochRef.current;
    void queryGate.run(`query:${epoch}`, (signal) =>
      freeLeakCheckQuery({ q: trimmed, providers, authorized: true, externalConsent: true }, signal),
    );
  };

  const submitPassword = () => {
    const raw = password;
    if (!raw || !status?.password.enabled || !authorized || !externalConsent || busyPassword) return;
    const epoch = epochRef.current;
    setError(null);
    setPasswordResult(null);
    setPassword("");
    void passwordGate.run(`password:${epoch}`, async (signal) => {
      // 哈希也归入请求闸门，覆盖计算失败、重复提交、清空和卸载。
      if (!globalThis.crypto?.subtle) throw new Error("当前浏览器无法安全计算哈希，请使用 HTTPS 或 localhost");
      const fullHash = await sha1HexUpper(raw);
      if (signal.aborted || epoch !== epochRef.current) throw new Error("检查已取消");
      const prefix = fullHash.slice(0, 5);
      const suffix = fullHash.slice(5);
      const response = await freeLeakPasswordRange({ prefix, authorized, externalConsent }, signal);
      return { response, prefix, suffix };
    });
  };

  const enabledProviders = status?.providers.filter((provider) => provider.enabled) ?? [];
  const selectedEnabledCount = enabledProviders.filter((provider) => selectedProviders.includes(provider.id)).length;
  const passwordEnabled = status?.password.enabled ?? false;
  const canSubmitEmail =
    Boolean(status) && selectedEnabledCount > 0 && authorized && externalConsent && q.trim().length > 0 && !busy;
  const canSubmitPassword =
    passwordEnabled && authorized && externalConsent && password.length > 0 && !busyPassword;
  const providerDocs = (id: string) => status?.providers.find((provider) => provider.id === id)?.documentation;

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>在线免费泄漏查询（独立授权）</h3>
          <p className="muted small">
            默认不勾选查询源 · 需单独勾选「自查授权」与「外部传输同意」 · 与本地库模式查询相互独立 · 查询内容只在内存、不留痕 ·
            无实时与完整性承诺，查不到 ≠ 安全
            {status ? ` · 限流 ${status.queriesPerMinute} 次/分钟` : ""}
          </p>
        </div>
        <button type="button" className="link" onClick={() => void loadStatus()} disabled={statusLoading}>
          刷新状态
        </button>
      </div>

      {statusLoading && !status ? <p className="muted small">正在加载在线查询状态…</p> : null}
      {statusError ? (
        <p className="error-text">在线查询状态读取失败：{statusError}（不影响本地库模式查询）</p>
      ) : null}
      {status ? <p className="muted small">{status.message}</p> : null}

      {status ? (
        <div className="row">
          <button type="button" className={mode === "email" ? "" : "secondary"} onClick={() => onModeChange("email")}>
            邮箱查询
          </button>
          <button
            type="button"
            className={mode === "password" ? "" : "secondary"}
            disabled={!passwordEnabled}
            title={passwordEnabled ? undefined : "密码检查当前未启用"}
            onClick={() => onModeChange("password")}
          >
            密码检查
          </button>
          <span className="muted small">
            {mode === "email"
              ? "对邮箱做在线泄漏查询：逐个勾选要使用的服务，默认全部不勾选"
              : "仅发送 SHA-1 前 5 位十六进制前缀；明文不出浏览器，后缀在本机比对"}
          </span>
        </div>
      ) : null}

      {status && mode === "email" ? (
        <>
          <div className="row">
            <label className="field">
              <span>邮箱</span>
              <input
                type="text"
                value={q}
                autoComplete="off"
                spellCheck={false}
                placeholder="name@example.com"
                onChange={(e) => onEmailChange(e.target.value)}
                disabled={busy}
              />
            </label>
          </div>

          {status.providers.length === 0 ? (
            <p className="muted small">状态接口未返回任何在线邮箱来源；请检查服务端在线查询配置。</p>
          ) : null}
          {status.providers.map((provider) => (
            <div key={provider.id}>
              <label className="checkline">
                <input
                  type="checkbox"
                  checked={selectedProviders.includes(provider.id)}
                  disabled={busy || !provider.enabled}
                  onChange={() => toggleProvider(provider.id)}
                />
                {provider.name}
                <span className="muted small">
                  （{provider.id} · {provider.free ? "免费" : "非免费"} · {provider.requiresKey ? "需要密钥" : "无需密钥"}
                  {provider.enabled ? " · 已启用" : " · 未启用"}）
                </span>
                {provider.id === "leakcheck" ? (
                  <a href={LEAKCHECK_ATTRIBUTION.href} target="_blank" rel="noreferrer">
                    {LEAKCHECK_ATTRIBUTION.text}
                  </a>
                ) : null}
              </label>
              <p className="muted small">
                {provider.disclosure}
                {provider.documentation ? (
                  <>
                    {" · "}
                    <a href={provider.documentation} target="_blank" rel="noreferrer">
                      官方出站说明
                    </a>
                  </>
                ) : null}
              </p>
              {!provider.enabled ? (
                <p className="muted small">
                  该来源当前由服务端配置停用：本面板不会启用或绕过，勾选框保持不可用；启用条件以上方披露说明与
                  <code className="path"> /api/leak-check/online/status </code>返回为准。
                </p>
              ) : null}
            </div>
          ))}

          <label className="checkline">
            <input
              type="checkbox"
              checked={authorized}
              onChange={(e) => setAuthorized(e.target.checked)}
              disabled={busy}
            />
            我确认本次查询仅用于自查，或已获得被查本人的明确授权
          </label>
          <label className="checkline">
            <input
              type="checkbox"
              checked={externalConsent}
              onChange={(e) => setExternalConsent(e.target.checked)}
              disabled={busy}
            />
            我明确同意：按上方披露说明，将本次提交内容发送给所选的第三方在线服务（境外服务器）
          </label>

          <div className="row">
            <button disabled={!canSubmitEmail} onClick={() => void submitEmail()}>
              {busy ? "查询中…" : "查询在线服务"}
            </button>
            <button type="button" onClick={clearAll} disabled={busy || busyPassword}>
              清空
            </button>
            {enabledProviders.length === 0 ? (
              <span className="muted small">当前没有已启用的在线邮箱来源，无法发起查询。</span>
            ) : null}
          </div>
        </>
      ) : null}

      {status && mode === "password" ? (
        <>
          <div className="row">
            <label className="field">
              <span>密码（只用于本机计算 SHA-1）</span>
              <input
                type="password"
                value={password}
                autoComplete="new-password"
                spellCheck={false}
                placeholder="要检查是否出现在已知泄漏集合的密码"
                onChange={(e) => onPasswordChange(e.target.value)}
                disabled={busyPassword}
              />
            </label>
          </div>
          <p className="muted small">
            浏览器只把 SHA-1 的前 5 位十六进制前缀发给服务端做 k-匿名区间查询；完整密码、完整哈希与后缀不离开本机，
            不进 URL、存储或日志，提交与清空后立即从内存清除。输入过程中不做任何实时校验。
          </p>
          <p className="muted small">
            {status.password.disclosure}
            {status.password.documentation ? (
              <>
                {" · "}
                <a href={status.password.documentation} target="_blank" rel="noreferrer">
                  官方出站说明
                </a>
              </>
            ) : null}
          </p>

          <label className="checkline">
            <input
              type="checkbox"
              checked={authorized}
              onChange={(e) => setAuthorized(e.target.checked)}
              disabled={busyPassword}
            />
            我确认本次检查仅用于自查，或已获得所涉本人的明确授权
          </label>
          <label className="checkline">
            <input
              type="checkbox"
              checked={externalConsent}
              onChange={(e) => setExternalConsent(e.target.checked)}
              disabled={busyPassword}
            />
            我明确同意：将密码 SHA-1 的前 5 位前缀发送给服务端并转发至对应的在线服务
          </label>

          <div className="row">
            <button disabled={!canSubmitPassword} onClick={() => void submitPassword()}>
              {busyPassword ? "检查中…" : "检查密码"}
            </button>
            <button type="button" onClick={clearAll} disabled={busy || busyPassword}>
              清空
            </button>
            {!passwordEnabled ? (
              <span className="muted small">密码检查当前未启用（以状态接口为准）。</span>
            ) : null}
          </div>
        </>
      ) : null}

      {error ? <p className="error-text">{error}</p> : null}

      {result ? (
        <p className="muted small">
          查询词 {result.queryMasked} · 查询时间 {new Date(result.checkedAt).toLocaleString()}
          （为本次查询发起时间，非数据更新时间）
        </p>
      ) : null}

      {result && !result.complete ? (
        <div className="notice">
          结果不完整：部分来源异常或未完成，以下仅反映已完成的部分，请勿当作完整结论使用。
        </div>
      ) : null}
      {result && result.matched === null ? (
        <div className="notice">无法给出整体命中结论（部分来源异常），请结合各来源状态自行判断。</div>
      ) : null}
      {result && result.matched === true ? (
        <div className="notice">
          所选在线服务命中泄漏记录：请尽快到相关服务修改密码并开启双因素认证。注意这不构成实时或完整性承诺。
        </div>
      ) : null}
      {result && result.matched === false && result.complete ? (
        <div className="notice">
          所选在线服务均未命中。注意：查不到不代表安全——在线免费服务覆盖有限，结果只作参考。
        </div>
      ) : null}
      {result?.disclaimer ? <p className="muted small">{result.disclaimer}</p> : null}

      {result && result.sources.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>来源</th>
                <th>状态</th>
                <th>泄漏记录</th>
                <th>说明</th>
              </tr>
            </thead>
            <tbody>
              {result.sources.map((source) => {
                const docs = providerDocs(source.provider);
                return (
                  <tr key={source.provider}>
                    <td>
                      {source.name}
                      <div className="muted small">
                        {source.provider}
                        {docs ? (
                          <>
                            {" · "}
                            <a href={docs} target="_blank" rel="noreferrer">
                              官方说明
                            </a>
                          </>
                        ) : null}
                      </div>
                    </td>
                    <td>{SOURCE_STATE_LABELS[source.state]}</td>
                    <td className="small">
                      {source.breaches.length > 0
                        ? source.breaches
                            .map((breach) => `${breach.name}${breach.date ? `（${breach.date}）` : ""}`)
                            .join("、")
                        : "—"}
                    </td>
                    <td className="small">{source.message}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {passwordResult ? (
        <>
          <p className="muted small">
            前缀 {passwordResult.prefix} · 查询时间 {new Date(passwordResult.checkedAt).toLocaleString()}
            （为本次查询发起时间，非数据更新时间）· 后缀已在本机比对，完整哈希未离开浏览器
          </p>
          {passwordResult.count > 0 ? (
            <div className="notice">
              该密码出现在已知泄漏集合中（约出现 {passwordResult.count} 次）。请立即更换该密码，并避免在其他站点复用。
            </div>
          ) : (
            <div className="notice">
              该密码未出现在返回的泄漏区间中。注意：查不到不代表安全——数据覆盖有限，不构成任何安全承诺，也非实时结论。
            </div>
          )}
        </>
      ) : null}

      <p className="muted small">
        接口说明（与本地库模式查询相互独立，均不进 URL / 存储 / 日志）：
        <br />· 状态：<code className="path">GET /api/leak-check/online/status</code>
        （静态本地状态，不触发上游调用）
        <br />· 邮箱查询：<code className="path">POST /api/leak-check/online/query</code>
        （请求体须带 <code className="path">{"{ authorized: true, externalConsent: true }"}</code>
        ；经控制面本机代理转发给所选第三方）
        <br />· 密码检查：<code className="path">POST /api/leak-check/online/password</code>
        （仅发送 SHA-1 前 5 位前缀；后缀在本机比对）
        <br />· 来源可用性以状态接口返回的 enabled 为准；被停用的来源本面板不会启用或绕过，也不提供任何付费密钥。
      </p>
    </div>
  );
}
