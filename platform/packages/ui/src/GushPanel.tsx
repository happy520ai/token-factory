import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type GushSessionEvent, type GushSessionSummary, type GushStatus } from "./api.js";

export default function GushPanel() {
  const [status, setStatus] = useState<GushStatus | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [cwd, setCwd] = useState(".");
  const [model, setModel] = useState("");
  const [prompt, setPrompt] = useState("");
  const [events, setEvents] = useState<GushSessionEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.gushStatus();
      setStatus(next);
      setActiveId((current) => current && next.sessions.some((item) => item.id === current) ? current : next.sessions[0]?.id ?? null);
      setError(null);
    } catch (e) { setError((e as Error).message); }
  }, []);

  useEffect(() => { void load(); const timer = setInterval(() => void load(), 10_000); return () => clearInterval(timer); }, [load]);

  const active = useMemo(() => status?.sessions.find((item) => item.id === activeId) ?? null, [activeId, status]);
  useEffect(() => {
    if (!active) { setEvents([]); return; }
    let stopped = false;
    const refresh = async () => {
      try { const result = await api.gushEvents(active.id); if (!stopped) setEvents(result.events); }
      catch (e) { if (!stopped) setError((e as Error).message); }
    };
    void refresh(); const timer = setInterval(() => void refresh(), 1200);
    return () => { stopped = true; clearInterval(timer); };
  }, [active?.id]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault(); setBusy("create"); setError(null); setNotice(null);
    try {
      const session = await api.gushCreateSession({ title: title.trim() || undefined, cwd: cwd.trim() || ".", model: model.trim() || undefined });
      setTitle(""); setActiveId(session.id); setEvents([]); await load(); setNotice(`会话「${session.title}」已创建。`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const send = async (event: React.FormEvent) => {
    event.preventDefault(); if (!active || !prompt.trim()) return;
    const text = prompt; setPrompt(""); setBusy("prompt"); setError(null); setNotice(null);
    try {
      const result = await api.gushPrompt(active.id, text);
      setEvents((current) => [...new Map([...current, ...result.events].map((item) => [item.seq, item])).values()].sort((a, b) => a.seq - b.seq));
      await load();
    } catch (e) { setPrompt(text); setError((e as Error).message); } finally { setBusy(null); }
  };

  const close = (session: GushSessionSummary) => {
    if (!window.confirm(`确定结束 Gush 会话「${session.title}」？`)) return;
    setBusy(`close:${session.id}`); void api.gushCloseSession(session.id).then(() => load()).catch((e) => setError((e as Error).message)).finally(() => setBusy(null));
  };

  return <section className="stack">
    <div className="panel">
      <div className="panel-head"><div><h3>Gush Studio · 托管终端 / 模型</h3><p className="muted small">网关直接托管 Gush 的 app-server（stdio JSON-RPC），每个管理员身份独立工作区；登录 token 只在服务端内存注入，不返回浏览器。</p></div>
        <div className="row">{status ? <span className={`badge ${status.configured ? "running" : "starting"}`}>{status.configured ? "已发现 Gush" : "未就绪"}</span> : null}<button className="secondary small" onClick={() => void load()}>刷新</button></div>
      </div>
      {status ? <><dl className="kv"><dt>app-server</dt><dd className="mono">{status.binary || "未配置"}</dd><dt>登录文件</dt><dd className="mono">{status.authPath || "未配置"}</dd><dt>默认模型</dt><dd className="mono">{status.model}</dd><dt>工作区</dt><dd className="mono">{status.workspace}</dd><dt>并发</dt><dd>最多 {status.limits.maxSessions} 个 · 空闲 {status.limits.idleMinutes} 分钟回收</dd></dl>{status.issues.length ? <ul className="ccode-issues">{status.issues.map((item) => <li key={item}>{item}</li>)}</ul> : null}</> : <div className="muted">读取状态中…</div>}
      {error ? <p className="error-text" role="alert">{error}</p> : null}{notice ? <p className="notice">{notice}</p> : null}
    </div>
    <div className="panel">
      <div className="panel-head"><div><h3>创建 Gush 会话</h3><p className="muted small">模型名使用 Gush 本地目录中的原始 ID，例如 gemini-4-neon。任务权限固定为 read-only / approval never。</p></div></div>
      <form className="row wrap" onSubmit={(event) => void create(event)}><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="会话名称" aria-label="会话名称" maxLength={80}/><input value={cwd} onChange={(event) => setCwd(event.target.value)} placeholder="工作目录（相对 Gush 托管区）" aria-label="工作目录" maxLength={240}/><input value={model} onChange={(event) => setModel(event.target.value)} placeholder={status?.model ?? "模型 ID（可选）"} aria-label="Gush 模型" maxLength={160}/><button type="submit" disabled={busy !== null || !status?.configured}>{busy === "create" ? "创建中…" : "创建会话"}</button></form>
    </div>
    <div className="panel"><div className="panel-head"><div><h3>会话</h3><p className="muted small">事件流只回传可见文本；工作区与会话按登录 owner 隔离。</p></div></div><div className="row wrap">{(status?.sessions ?? []).map((session) => <button key={session.id} className={active?.id === session.id ? "" : "secondary"} onClick={() => setActiveId(session.id)}>{session.title} · {session.status}</button>)}{!status?.sessions.length ? <span className="muted small">还没有会话。</span> : null}{active ? <button className="danger small" disabled={busy !== null} onClick={() => close(active)}>结束会话</button> : null}</div>
      {active ? <><p className="muted small mono">{active.cwd} · {active.model}{active.error ? ` · ${active.error}` : ""}</p><div className="panel acp-output" aria-live="polite">{events.length ? events.map((item) => <pre key={item.seq}><strong>{item.type}</strong>{item.text ? ` · ${item.text}` : ""}</pre>) : <span className="muted">等待消息…</span>}</div><form className="row wrap" onSubmit={(event) => void send(event)}><textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="输入任务…" aria-label="Gush 任务" rows={3} maxLength={64 * 1024}/><button type="submit" disabled={busy !== null || active.status === "busy" || !prompt.trim()}>{busy === "prompt" ? "运行中…" : "发送任务"}</button>{active.status === "busy" ? <button type="button" className="secondary" onClick={() => void api.gushCancel(active.id)}>取消</button> : null}</form></> : null}</div>
  </section>;
}
