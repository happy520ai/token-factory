import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type AcpSessionEvent, type AcpSessionSummary, type AcpStatus } from "./api.js";

export default function PhanthyPanel() {
  const [status, setStatus] = useState<AcpStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [cwd, setCwd] = useState(".");
  const [approval, setApproval] = useState<"deny" | "allow">("deny");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [events, setEvents] = useState<AcpSessionEvent[]>([]);

  const load = useCallback(async () => {
    try {
      const next = await api.phanthyAcpStatus();
      setStatus(next);
      setLoadError(null);
      setActiveId((current) => current && next.sessions.some((item) => item.id === current) ? current : next.sessions[0]?.id ?? null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const active = useMemo(() => status?.sessions.find((item) => item.id === activeId) ?? null, [activeId, status]);

  useEffect(() => {
    if (!active) { setEvents([]); return; }
    let stopped = false;
    const refreshEvents = async () => {
      try {
        const result = await api.phanthyAcpEvents(active.id);
        if (!stopped) setEvents(result.events);
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      }
    };
    void refreshEvents();
    const timer = setInterval(() => void refreshEvents(), 1200);
    return () => { stopped = true; clearInterval(timer); };
  }, [active?.id]);

  const act = async (key: string, task: () => Promise<unknown>, message: string) => {
    setBusy(key); setError(null); setNotice(null);
    try { await task(); await load(); setNotice(message); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const createSession = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("create"); setError(null); setNotice(null);
    try {
      const session = await api.phanthyAcpCreateSession({ title: title.trim() || undefined, cwd: cwd.trim() || ".", approval });
      setTitle(""); setActiveId(session.id); setEvents([]);
      await load(); setNotice(`会话「${session.title}」已创建。`);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const sendPrompt = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!active || !prompt.trim()) return;
    const text = prompt;
    setPrompt(""); setBusy("prompt"); setError(null); setNotice(null);
    try {
      const result = await api.phanthyAcpPrompt(active.id, text);
      setEvents((current) => {
        const merged = new Map(current.map((item) => [item.seq, item]));
        for (const item of result.events) merged.set(item.seq, item);
        return [...merged.values()].sort((a, b) => a.seq - b.seq);
      });
      await load();
    } catch (e) { setError((e as Error).message); setPrompt(text); }
    finally { setBusy(null); }
  };

  const closeSession = (session: AcpSessionSummary) => {
    if (!window.confirm(`确定结束 Phanthy ACP 会话「${session.title}」？`)) return;
    void act(`close:${session.id}`, () => api.phanthyAcpCloseSession(session.id), "会话已结束。");
  };

  return <section className="stack">
    <div className="panel">
      <div className="panel-head"><div><h3>Phanthy 官方 CLI · ACP</h3><p className="muted small">通过官方 PCL 启动 Phanthy Code ACP；只检查 PCL 登录凭据文件是否存在，不读取凭据内容。此状态不代表服务端已授予模型调用权限。权限默认拒绝，工作目录限制在专属托管区。</p></div>
        <div className="row">{status ? <span className={`badge ${status.configured ? "running" : "starting"}`}>{status.configured ? "PCL 已登录 · CLI 可启动" : "授权或安装未就绪"}</span> : null}<button className="secondary small" disabled={busy !== null} onClick={() => void load()}>刷新</button></div>
      </div>
      {loadError ? <p className="error-text">状态读取失败：{loadError}</p> : null}
      {status ? <><p className="muted small">{status.configured ? `PCL 登录状态已检测到 · ${status.agents.filter((agent) => agent.alive).length} 个 Agent 进程（不代表模型权限可用）` : status.issues.join("；")}</p>
        <form className="row wrap" onSubmit={(event) => void createSession(event)}>
          <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="会话名称（可选）" aria-label="会话名称" maxLength={80} />
          <input value={cwd} onChange={(event) => setCwd(event.target.value)} placeholder="工作目录（相对托管工作区）" aria-label="工作目录" maxLength={240} />
          <select value={approval} onChange={(event) => setApproval(event.target.value === "allow" ? "allow" : "deny")} aria-label="权限审批策略">
            <option value="deny">工具与文件权限：全部拒绝</option><option value="allow">工具与文件权限：自动批准（高风险）</option>
          </select>
          <button type="submit" disabled={!status.configured || busy !== null}>{busy === "create" ? "创建中…" : "创建会话"}</button>
        </form>
        <p className="muted small">ACP 工作区位于服务器配置目录下的 phanthy-acp-workspace，并按管理员身份隔离。提交任务前先确认目录中不含不应被模型读取的文件。自动批准会允许 Agent 执行其请求的权限操作。</p>
      </> : <div className="muted">读取状态中…</div>}
      {error ? <p className="error-text" role="alert">{error}</p> : null}{notice ? <p className="notice">{notice}</p> : null}
    </div>
    <div className="panel">
      <div className="panel-head"><div><h3>托管会话</h3><p className="muted small">每个管理员身份独立隔离会话；输出会自动进行常见密钥脱敏。</p></div></div>
      <div className="row wrap">
        {(status?.sessions ?? []).map((session) => <button key={session.id} className={active?.id === session.id ? "" : "secondary"} onClick={() => setActiveId(session.id)}>{session.title} · {session.status}</button>)}
        {!status?.sessions.length ? <span className="muted small">还没有会话。</span> : null}
        {active ? <button className="danger small" disabled={busy !== null} onClick={() => closeSession(active)}>结束会话</button> : null}
      </div>
      {active ? <>
        <p className="muted small">{active.cwd} · 审批：{active.approval === "deny" ? "拒绝" : "自动批准"}{active.error ? ` · ${active.error}` : ""}</p>
        <div className="panel acp-output" aria-live="polite">{events.length ? events.map((item) => <pre key={item.seq}><strong>{item.type}</strong>{item.text ? ` · ${item.text}` : ""}</pre>) : <span className="muted">等待消息…</span>}</div>
        <form className="row wrap" onSubmit={(event) => void sendPrompt(event)}>
          <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="输入任务…" aria-label="Phanthy 任务" rows={3} maxLength={64 * 1024} />
          <button type="submit" disabled={busy !== null || active.status === "busy" || !prompt.trim()}>{busy === "prompt" ? "运行中…" : "发送任务"}</button>
          {active.status === "busy" ? <button type="button" className="secondary" disabled={busy !== null} onClick={() => void act("cancel", () => api.phanthyAcpCancel(active.id), "已请求取消。")}>取消</button> : null}
        </form>
      </> : null}
    </div>
  </section>;
}
