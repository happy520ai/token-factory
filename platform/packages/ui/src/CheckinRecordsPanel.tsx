import { useCallback, useEffect, useState } from "react";
import { api, type CheckinRecordItem } from "./api.js";

const PAGE_SIZE = 20;

/** Engine outcome literals → console labels (same wording as the native panel). */
function outcomeView(outcome?: string): { label: string; className: string } {
  switch (outcome) {
    case "success":
      return { label: "成功领取", className: "running" };
    case "already":
      return { label: "今日已领", className: "starting" };
    case "pending":
      return { label: "未领取", className: "starting" };
    case "captcha":
      return { label: "需要人工验证", className: "starting" };
    case "failed":
      return { label: "失败", className: "failed" };
    default:
      return { label: outcome || "—", className: "stopped" };
  }
}

const SOURCE_LABEL: Record<string, string> = {
  schedule: "定时",
  makeup: "补签",
  startup: "补签",
  manual: "手动",
  single: "单签",
  activity: "活动",
};

function sourceLabel(source?: string): string {
  if (!source) return "—";
  return SOURCE_LABEL[source] ?? source;
}

function timeText(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "—";
  return new Date(ts).toLocaleString();
}

/**
 * Recent check-in attempts (engine ledger): who ran, when, and what came back.
 * Answers "did today's check-in actually happen?" without opening the native panel.
 */
export default function CheckinRecordsPanel() {
  const [records, setRecords] = useState<CheckinRecordItem[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (nextOffset: number, replace: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const data = await api.checkinRecords({ limit: PAGE_SIZE, offset: nextOffset });
      setRecords((prev) => (replace ? data.records : [...prev, ...data.records]));
      setTotal(data.total);
      setOffset(nextOffset);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(0, true);
  }, [load]);

  const hasMore = records.length < total;

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>最近签到记录</h3>
          <p className="muted small">
            引擎自己记的逐次台账（含定时、补签、手动与单签），按时间倒序。签到失败会写明原因，补签只处理当天没签上的账号。
          </p>
        </div>
        <div className="row">
          <button className="secondary" disabled={busy} onClick={() => void load(0, true)}>
            {busy ? "读取中…" : "刷新"}
          </button>
        </div>
      </div>

      {error ? <p className="error-text">{error}</p> : null}

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>账号</th>
              <th>来源</th>
              <th>结果</th>
              <th>备注</th>
            </tr>
          </thead>
          <tbody>
            {records.map((row, index) => {
              const outcome = outcomeView(row.outcome);
              return (
                <tr key={`${row.rowId ?? "row"}:${row.ts}:${index}`}>
                  <td className="small mono">{timeText(row.ts)}</td>
                  <td>
                    <div>{row.accountName || row.accountId || "—"}</div>
                    {row.provider ? <div className="muted small">{row.provider}</div> : null}
                  </td>
                  <td className="small">{sourceLabel(row.source)}</td>
                  <td>
                    <span className={`badge ${outcome.className}`}>{outcome.label}</span>
                  </td>
                  <td className="small">
                    {row.error ? (
                      <span className="error-text">{row.error}</span>
                    ) : row.message || row.keptActive ? (
                      row.message || "保活成功"
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              );
            })}
            {records.length === 0 && !error ? (
              <tr>
                <td colSpan={5} className="muted">
                  还没有签到记录；执行一次签到或等定时任务触发后会出现。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {hasMore ? (
        <div className="row">
          <button className="secondary small" disabled={busy} onClick={() => void load(offset + PAGE_SIZE, false)}>
            加载更多（已显示 {records.length}/{total}）
          </button>
        </div>
      ) : null}
    </div>
  );
}
