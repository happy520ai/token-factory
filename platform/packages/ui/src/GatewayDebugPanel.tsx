import { useCallback, useEffect, useState } from "react";
import { api, type GatewayDebugEntry, type GatewayDebugListItem } from "./api.js";

export default function GatewayDebugPanel() {
  const [settings, setSettings] = useState<{ enabled: boolean; retentionDays: number; maxBytes: number } | null>(null);
  const [entries, setEntries] = useState<GatewayDebugListItem[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [retentionDays, setRetentionDays] = useState("7");
  const [maxKb, setMaxKb] = useState("64");
  const [detail, setDetail] = useState<GatewayDebugEntry | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const data = await api.gatewayDebug();
    setSettings(data.settings);
    setEnabled(data.settings.enabled);
    setRetentionDays(String(data.settings.retentionDays));
    setMaxKb(String(Math.round(data.settings.maxBytes / 1024)));
    setEntries(data.entries);
  }, []);

  useEffect(() => {
    void load().catch((e: Error) => setError(e.message));
  }, [load]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const data = await api.setGatewayDebug({
        enabled,
        retentionDays: Number(retentionDays),
        maxBytes: Math.max(4, Number(maxKb)) * 1024,
      });
      setSettings(data.settings);
      setNotice(data.settings.enabled ? "调试日志已开启；只记录之后的新请求。" : "调试日志已关闭。");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const open = async (id: number) => {
    setBusy(`open:${id}`);
    setError(null);
    try {
      const data = await api.gatewayDebugEntry(id);
      setDetail(data.entry);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>网关调试日志</h3>
          <p className="muted small">
            默认关闭。开启后按请求记录请求/响应正文，可能包含源码、提示词或密钥；只写入本机 SQLite，并按保留期自动清理。
          </p>
        </div>
        <div className="row">
          <button className="secondary" disabled={busy !== null} onClick={() => void load()}>
            刷新
          </button>
          <button
            className="danger"
            disabled={busy !== null || entries.length === 0}
            onClick={() => {
              if (!window.confirm("确定清空所有调试日志？")) return;
              void api.clearGatewayDebug().then(() => {
                setDetail(null);
                return load();
              });
            }}
          >
            清空日志
          </button>
        </div>
      </div>

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <form className="row wrap" onSubmit={(event) => void save(event)}>
        <label className="checkline">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          启用正文捕获
        </label>
        <label className="field inline">
          保留天数
          <input
            type="number"
            min={1}
            max={30}
            value={retentionDays}
            onChange={(event) => setRetentionDays(event.target.value)}
          />
        </label>
        <label className="field inline">
          单条上限 KB
          <input
            type="number"
            min={4}
            max={1024}
            value={maxKb}
            onChange={(event) => setMaxKb(event.target.value)}
          />
        </label>
        <button type="submit" disabled={busy !== null}>
          {busy === "save" ? "保存中…" : "保存设置"}
        </button>
        <span className="muted small">
          当前：{settings?.enabled ? "已开启" : "已关闭"} · 保留 {settings?.retentionDays ?? "—"} 天 ·{" "}
          {settings ? Math.round(settings.maxBytes / 1024) : "—"} KB/条
        </span>
      </form>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>引擎</th>
              <th>模型</th>
              <th>状态</th>
              <th>耗时</th>
              <th>流式</th>
              <th>正文</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => (
              <tr key={entry.id}>
                <td className="small">{new Date(entry.ts).toLocaleString()}</td>
                <td>{entry.engine}</td>
                <td className="mono small">{entry.model || "—"}</td>
                <td>
                  <span className={`badge ${entry.status < 400 ? "running" : "failed"}`}>{entry.status}</span>
                </td>
                <td>{entry.ms} ms</td>
                <td>{entry.stream ? "是" : "否"}</td>
                <td className="small">
                  {entry.requestBytes} / {entry.responseBytes} B
                  {entry.truncated ? " · 已截断" : ""}
                </td>
                <td className="right">
                  <button
                    className="secondary small"
                    disabled={busy !== null}
                    onClick={() => void open(entry.id)}
                  >
                    查看
                  </button>
                </td>
              </tr>
            ))}
            {entries.length === 0 ? (
              <tr>
                <td colSpan={8} className="muted">
                  还没有调试记录。开启后发起一次网关请求，再刷新。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {detail ? (
        <div className="panel">
          <div className="panel-head">
            <div>
              <h3>请求 #{detail.id}</h3>
              <p className="muted small">
                {new Date(detail.ts).toLocaleString()} · {detail.engine} · {detail.model} · HTTP {detail.status} ·{" "}
                {detail.ms} ms · request id {detail.requestId ?? "—"}
              </p>
            </div>
            <button className="link" onClick={() => setDetail(null)}>
              关闭
            </button>
          </div>
          <div className="debug-grid">
            <div>
              <div className="muted small">请求正文</div>
              <pre className="logs">{detail.requestBody || "(empty)"}</pre>
            </div>
            <div>
              <div className="muted small">响应正文</div>
              <pre className="logs">{detail.responseBody || "(empty)"}</pre>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
