import { useCallback, useEffect, useState } from "react";
import { api, type RoutingPolicySnapshot } from "./api.js";

const MODE_LABEL: Record<RoutingPolicySnapshot["mode"], string> = {
  expiry: "到期优先",
  spread: "轮询分摊",
  idle: "未执行",
  error: "异常",
};

const MODE_HINT: Record<RoutingPolicySnapshot["mode"], string> = {
  expiry: "有积分即将到期：只用这些账号，先烧快过期的额度",
  spread: "没有临期积分：所有可用账号轮询分摊",
  idle: "策略尚未执行",
  error: "最近一次执行失败，10 秒后重试",
};

export default function RoutingPolicyPanel() {
  const [state, setState] = useState<RoutingPolicySnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await api.routingPolicy());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const run = async () => {
    setBusy(true);
    try {
      setState(await api.runRoutingPolicy());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel">
      <h3>账号路由策略</h3>
      <p className="muted small">
        {state ? MODE_HINT[state.mode] : "读取中…"}
        {state ? ` · 到期窗口 ${state.expiryDays} 天` : ""}
      </p>
      {error ? <div className="notice error-text">读取失败：{error}</div> : null}
      {state ? (
        <>
          <div className="row wrap">
            <span className={`badge ${state.mode === "error" ? "failed" : "running"}`}>
              {state.enabled ? MODE_LABEL[state.mode] : "已停用"}
            </span>
            <span className="muted small">
              上次执行 {state.lastRunAt ? new Date(state.lastRunAt).toLocaleTimeString() : "—"}
              {" · "}
              {state.models.length} 个模型受管
            </span>
            <button className="secondary small" disabled={busy} onClick={() => void run()}>
              {busy ? "执行中…" : "立即执行"}
            </button>
          </div>
          {state.lastError ? <div className="notice error-text">{state.lastError}</div> : null}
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
                  <th>到期账号</th>
                  <th>被排除</th>
                </tr>
              </thead>
              <tbody>
                {state.models.map((model) => (
                  <tr key={model.model}>
                    <td>{model.model}</td>
                    <td>{model.strategy === "order" ? "顺序（先到期先用）" : "轮询分摊"}</td>
                    <td className="muted small">{model.providers.join(" / ")}</td>
                    <td>{model.expiring || "—"}</td>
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
