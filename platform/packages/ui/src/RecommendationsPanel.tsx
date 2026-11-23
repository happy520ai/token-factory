import { useCallback, useEffect, useState } from "react";
import { api, type RecommendationsSnapshot } from "./api.js";

/** 「N 小时后到期」比时间戳更适合放进推荐卡片。 */
function formatExpiry(expiresAt: number): string {
  const ms = expiresAt - Date.now();
  if (ms <= 0) return "已到期";
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return "不足 1 小时到期";
  if (hours < 24) return `${hours} 小时后到期`;
  return `${Math.floor(hours / 24)} 天后到期`;
}

export default function RecommendationsPanel() {
  const [state, setState] = useState<RecommendationsSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setState(await api.recommendations());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    // 与后端 60 秒缓存一致：轮询拿新结果，不会反复压引擎。
    const timer = setInterval(() => void load(), 60_000);
    return () => clearInterval(timer);
  }, [load]);

  const refresh = async () => {
    setBusy(true);
    try {
      setState(await api.refreshRecommendations());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const failed = Boolean(state?.note.startsWith("推荐计算失败"));

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>今日推荐</h3>
          <p className="muted small">
            {state
              ? `${state.note} · 生成于 ${new Date(state.generatedAt).toLocaleTimeString()}`
              : "读取中…"}
          </p>
        </div>
        <button className="secondary small" disabled={busy} onClick={() => void refresh()}>
          {busy ? "刷新中…" : "刷新"}
        </button>
      </div>
      <p className="muted small">
        数据源：Agent2API 账号池积分包。排序：临期积分优先，可用账号多者优先（兼顾分摊速度）。推荐窗口默认
        30 天。
      </p>
      {error ? <div className="notice error-text">读取失败：{error}</div> : null}
      {failed ? <div className="notice error-text">{state?.note}</div> : null}
      {state && !failed ? (
        <>
          {state.items.length < 3 ? (
            <p className="muted small">
              候选不足 3 个（当前 {state.items.length} 个）——模型流量范围或账号池较小。
            </p>
          ) : null}
          <div className="stack">
            {state.items.map((item, index) => (
              <div className="card" key={item.model}>
                <div className="card-title">
                  <span className="mono">
                    #{index + 1} {item.model}
                  </span>
                  <span className={`badge ${item.mode === "expiry" ? "running" : ""}`}>
                    {item.mode === "expiry" ? "临期优先" : "分摊"}
                  </span>
                </div>
                <div className="small">{item.reason}</div>
                {item.expiringAccounts.length ? (
                  <div className="small" style={{ marginTop: 6 }}>
                    {item.expiringAccounts.map((account) => (
                      <div key={account.id} className="muted">
                        · {account.name}（{account.provider}）· 剩 {account.remaining} ·{" "}
                        {formatExpiry(account.expiresAt)}
                      </div>
                    ))}
                  </div>
                ) : null}
                <div className="muted small" style={{ marginTop: 6 }}>
                  可用账号 {item.availableAccounts} 个
                  {item.providers.length ? ` · ${item.providers.join(" / ")}` : ""}
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}
