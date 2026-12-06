import { useCallback, useEffect, useRef, useState } from "react";
import { LatestRequestGate } from "./latest-request.js";
import {
  inferLeakQueryType,
  leakCheckQuery,
  leakCheckStatus,
  type LeakCheckFieldKey,
  type LeakCheckQueryResult,
  type LeakCheckQueryType,
  type LeakCheckStatus,
} from "./leak-check-api.js";

const TYPE_LABELS: Record<LeakCheckQueryType, string> = {
  phone: "手机号",
  email: "邮箱",
  id: "证件号",
  qq: "QQ",
};

const FIELD_LABELS: Record<LeakCheckFieldKey, string> = {
  id: "证件号",
  name: "姓名",
  receiver: "收件人",
  nickname: "昵称",
  phone: "手机号",
  address: "地址",
  car: "车牌",
  email: "邮箱",
  qq: "QQ",
  weibo: "微博",
  contact: "联系方式",
  company: "公司/单位",
  source: "来源",
};

const STATE_LABELS: Record<LeakCheckStatus["state"], string> = {
  ready: "就绪",
  unconfigured: "未配置",
  error: "异常",
};

/**
 * 泄漏查询面板：只面向自查或已获本人明确授权的查询。
 *
 * 隐私红线（面板层保证）：
 * - 查询词只在内存里，不进 localStorage / sessionStorage / URL，不留任何历史；
 * - 结果只展示服务端返回的脱敏字段与来源文本，不做任何还原；
 * - 提交前必须显式勾选授权框（默认不勾选），清空会一并撤销授权；
 * - 无命中 ≠ 安全：本地库覆盖有限，面板必须明示这一点。
 *
 * 并发与生命周期：status / query 各走一个 LatestRequestGate，
 * 新查询会中止旧查询，卸载后所有回调静默，旧结果不会覆盖新状态。
 */
export default function LeakCheckPanel() {
  const [status, setStatus] = useState<LeakCheckStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LeakCheckQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mounted = useRef(false);

  const statusGateRef = useRef<LatestRequestGate<LeakCheckStatus> | null>(null);
  if (statusGateRef.current === null) {
    statusGateRef.current = new LatestRequestGate<LeakCheckStatus>({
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

  const queryGateRef = useRef<LatestRequestGate<LeakCheckQueryResult> | null>(null);
  if (queryGateRef.current === null) {
    queryGateRef.current = new LatestRequestGate<LeakCheckQueryResult>({
      onSuccess: (value) => {
        if (mounted.current) {
          setResult(value);
          setError(null);
        }
      },
      onError: (err) => {
        if (mounted.current) setError((err as Error).message);
      },
      onLoading: (loading) => {
        if (mounted.current) setBusy(loading);
      },
    });
  }
  const queryGate = queryGateRef.current;

  const loadStatus = useCallback(
    () => statusGate.run("status", (signal) => leakCheckStatus(signal)),
    [statusGate],
  );

  useEffect(() => {
    mounted.current = true;
    void loadStatus();
    return () => {
      mounted.current = false;
      statusGate.dispose();
      queryGate.dispose();
    };
  }, [loadStatus, statusGate, queryGate]);

  const submit = () => {
    const trimmed = q.trim();
    if (!status?.ready || !authorized || !trimmed || busy) return;
    setError(null);
    void queryGate.run(trimmed, (signal) => leakCheckQuery({ q: trimmed, authorized: true }, signal));
  };

  // 查询内容变化即清掉上一次结果，避免把旧答案冒充成新查询的结论。
  const onQueryChange = (value: string) => {
    setQ(value);
    if (result) setResult(null);
  };

  const clearAll = () => {
    setQ("");
    setResult(null);
    setError(null);
    // 撤销授权：下一次查询必须重新显式勾选。
    setAuthorized(false);
  };

  const inferred = inferLeakQueryType(q);
  const canSubmit = Boolean(status?.ready) && authorized && q.trim().length > 0 && !busy;
  const fieldRows = result
    ? (Object.entries(result.fields) as Array<[LeakCheckFieldKey, string[]]>).filter(
        ([, values]) => values.length > 0,
      )
    : [];

  const privacyBits = status
    ? [
        status.privacy.localOnly ? "仅本地库查询" : null,
        status.privacy.maskedOnly ? "仅返回脱敏结果" : null,
        status.privacy.queryHistory ? "会记录查询历史" : "不保存查询历史",
      ].filter((bit): bit is string => bit !== null)
    : [];

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>泄漏查询</h3>
          <p className="muted small">
            仅限自查或已获本人明确授权 · 本地库 · 全程脱敏 · 查询不留痕
            {status ? ` · 库 ${status.version} · ${STATE_LABELS[status.state]}` : ""}
          </p>
        </div>
        <button type="button" className="link" onClick={() => void loadStatus()} disabled={statusLoading}>
          刷新状态
        </button>
      </div>

      {statusLoading && !status ? <p className="muted small">正在加载泄漏查询状态…</p> : null}
      {statusError ? <p className="error-text">状态读取失败：{statusError}</p> : null}

      {status && !status.ready ? (
        <div className="notice">
          <p>{status.message || "泄漏查询库未配置。"}</p>
          <p className="muted small">
            配置方法：设置环境变量 <code className="path">CODING_HUB_LEAK_CHECK_DB</code> 指向泄漏查询库文件（默认{" "}
            <code className="path">&lt;平台数据目录&gt;/leak-check/leak-check.db</code>）。
            本面板不提供、也不允许导入或生成任何泄漏数据集。
          </p>
        </div>
      ) : null}

      {status?.ready ? (
        <>
          <div className="row">
            <label className="field">
              <span>查询内容</span>
              <input
                type="text"
                value={q}
                autoComplete="off"
                spellCheck={false}
                placeholder="手机号 / 邮箱 / 证件号 / QQ"
                onChange={(e) => onQueryChange(e.target.value)}
                disabled={busy}
              />
            </label>
            <span className="muted small">
              {q.trim()
                ? inferred
                  ? `识别类型：${TYPE_LABELS[inferred]}`
                  : "未能自动识别类型，由服务端判定"
                : `支持类型：${status.supportedTypes.map((t) => TYPE_LABELS[t] ?? t).join(" / ")}`}
            </span>
          </div>

          <label className="checkline">
            <input
              type="checkbox"
              checked={authorized}
              onChange={(e) => setAuthorized(e.target.checked)}
              disabled={busy}
            />
            我确认本次查询仅用于自查，或已获得被查本人的明确授权
          </label>

          <div className="row">
            <button disabled={!canSubmit} onClick={() => void submit()}>
              {busy ? "查询中…" : "查询"}
            </button>
            <button type="button" onClick={clearAll} disabled={busy}>
              清空
            </button>
            {status ? (
              <span className="muted small">
                限流 {status.limits.queriesPerMinute} 次/分钟 · 单次最多返回 {status.limits.maxRecords} 条 ·{" "}
                {privacyBits.join(" · ")}
              </span>
            ) : null}
          </div>

          {error ? <p className="error-text">{error}</p> : null}

          {result && !result.matched ? (
            <div className="notice">
              未命中记录。注意：查不到不代表安全——本地库覆盖有限，本结果只能作为参考，不能作为安全承诺。
            </div>
          ) : null}

          {result && result.matched ? (
            <>
              <p className="muted small">
                识别类型 {TYPE_LABELS[result.type] ?? result.type} · 查询词 {result.queryMasked} · 命中{" "}
                {result.recordCount} 条
                {result.truncated ? " · 结果已截断" : ""} · 递归深度 {result.depthReached}
              </p>
              {fieldRows.length > 0 ? (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>字段</th>
                        <th>脱敏内容</th>
                      </tr>
                    </thead>
                    <tbody>
                      {fieldRows.map(([key, values]) => (
                        <tr key={key}>
                          <td>{FIELD_LABELS[key] ?? key}</td>
                          <td>{values.join("、")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted small">命中 {result.recordCount} 条，但本次未返回明细字段。</p>
              )}
            </>
          ) : null}
        </>
      ) : null}

      <p className="muted small">
        接口说明（查询只走控制面本机代理，不会发往第三方）：
        <br />· 控制台代理：<code className="path">GET /api/leak-check/status</code>、
        <code className="path">POST /api/leak-check/query</code>（请求体须带{" "}
        <code className="path">{"{ authorized: true }"}</code>）
        <br />· 网关原生接口：<code className="path">GET /gw/leak-check/status</code>、
        <code className="path">POST /gw/leak-check/dig/masking</code>（使用网关 Token 鉴权；网关默认关闭，需设置环境变量{" "}
        <code className="path">CODING_HUB_LEAK_CHECK_GATEWAY=1</code> 开启
        {status ? `，当前：${status.gatewayEnabled ? "已开启" : "未开启"}` : ""}）
      </p>
    </div>
  );
}
