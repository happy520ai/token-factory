import { useCallback, useEffect, useState } from "react";
import { api, type BiviaKeyRecord, type BiviaKeysResponse } from "./api.js";

function timeOf(value: number | null): string {
  return value ? new Date(value).toLocaleString() : "—";
}

export default function BiviaPanel() {
  const [data, setData] = useState<BiviaKeysResponse | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api.biviaKeys());
      setError(null);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const addKeys = async () => {
    const keys = draft.split(/\r?\n/).map((key) => key.trim()).filter(Boolean);
    if (!keys.length) return;
    setBusy(true);
    try {
      const result = await api.addBiviaKeys(keys);
      setDraft("");
      await load();
      setNotice(`已加密托管 ${result.added.length} 把 Bivia 密钥`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (key: BiviaKeyRecord) => {
    setBusy(true);
    try { await api.enableBiviaKey(key.id, !key.enabled); await load(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };

  const remove = async (key: BiviaKeyRecord) => {
    if (!window.confirm(`删除 Bivia 密钥 ${key.masked}？`)) return;
    setBusy(true);
    try { await api.removeBiviaKey(key.id); await load(); setNotice("已删除密钥"); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h3>Bivia 决策 API 密钥池</h3>
          <p className="muted small">独立决策接口，不伪装成 Chat Completions 模型。密钥使用平台主密钥加密保存；上游只显示掩码。</p>
        </div>
        <button className="secondary small" disabled={busy} onClick={() => void load()}>刷新</button>
      </div>
      {error ? <div className="notice error-text" role="alert">{error}</div> : null}
      {notice ? <div className="notice">{notice}</div> : null}
      {data ? <>
        <div className="notice small">
          决策入口：<code>/gw/v1/bivia/&#123;boolean|choice|decide|score|set|span|extract|ground|ds|v1/systemone&#125;</code>
          <br />发现：<code>/gw/v1/bivia/models</code> · 能力：<code>/gw/v1/bivia/capabilities</code>
          <br />上游：<code>{data.baseUrl}</code> · 客户端使用 Coding Hub Token · 错误时在密钥池内轮换
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>密钥</th><th>调用</th><th>失败</th><th>最近使用</th><th>状态 / 操作</th></tr></thead>
            <tbody>
              {data.keys.map((key) => <tr key={key.id}>
                <td className="mono small">{key.masked}<div className="muted small">{key.label}</div></td>
                <td>{key.uses}</td>
                <td className={key.failures ? "error-text" : ""}>{key.failures}</td>
                <td className="small">{timeOf(key.lastUsedAt)}</td>
                <td><div className="row">
                  <button className="secondary small" disabled={busy} onClick={() => void toggle(key)}>{key.enabled ? "停用" : "启用"}</button>
                  <button className="danger small" disabled={busy} onClick={() => void remove(key)}>删除</button>
                </div></td>
              </tr>)}
              {data.keys.length === 0 ? <tr><td colSpan={5} className="muted">尚未托管密钥。</td></tr> : null}
            </tbody>
          </table>
        </div>
      </> : null}
      <h4 style={{ margin: "14px 0 6px" }}>添加密钥</h4>
      <p className="muted small">每行一把。提交后仅保存 AES-256-GCM 密文和掩码，响应不会回显原文。不要把密钥粘贴到其他地方。</p>
      <div className="row wrap">
        <textarea className="small" style={{ flex: 1, minHeight: 64 }} placeholder="粘贴 Bivia API key，一行一把" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button className="secondary small" disabled={busy || !draft.trim()} onClick={() => void addKeys()}>加密托管</button>
      </div>
    </div>
  );
}
