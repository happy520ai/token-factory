import { useCallback, useEffect, useRef, useState } from "react";
import { api, type PhanthyGuiMessage, type PhanthyGuiModel, type PhanthyGuiSession, type PhanthyGuiStatus } from "./api.js";

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const item = value as Record<string, unknown>;
  for (const key of ["text", "content", "delta", "message"]) {
    if (typeof item[key] === "string") return item[key] as string;
  }
  return "";
}

function eventLabel(value: unknown): string {
  if (!value || typeof value !== "object") return "事件";
  const type = (value as Record<string, unknown>).type;
  return typeof type === "string" ? type : "事件";
}

function clientMessageId(): string {
  try { return `coding-hub-${crypto.randomUUID()}`; }
  catch { return `coding-hub-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
}

export default function PhanthyGuiPanel() {
  const [status, setStatus] = useState<PhanthyGuiStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [workDir, setWorkDir] = useState("");
  const [models, setModels] = useState<PhanthyGuiModel[]>([]);
  const [modelId, setModelId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [active, setActive] = useState<PhanthyGuiSession | null>(null);
  const [messages, setMessages] = useState<PhanthyGuiMessage[]>([]);
  const [connected, setConnected] = useState(false);
  const modelsLoadedRef = useRef(false);
  const socketRef = useRef<WebSocket | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.phanthyGuiStatus();
      setStatus(next);
      setLoadError(null);
      if (!modelsLoadedRef.current && next.ready) {
        try {
          const catalog = await api.phanthyGuiModels();
          setModels(catalog.models);
          setModelId((current) => current || catalog.models.find((model) => model.recommended)?.id || catalog.models[0]?.id || "");
          modelsLoadedRef.current = true;
        } catch (e) {
          setLoadError((e as Error).message);
        }
      }
      setActive((current) => current && next.sessions.some((session) => session.id === current.id)
        ? next.sessions.find((session) => session.id === current.id) ?? current
        : next.sessions[0] ?? null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    const socket = socketRef.current;
    socketRef.current = null;
    socket?.close();
    setConnected(false);
    setMessages([]);
    if (!active) return;
    let cancelled = false;
    const open = async () => {
      try {
        const history = await api.phanthyGuiMessages(active.id);
        if (!cancelled) setMessages(history.messages);
        const { ticket } = await api.phanthyGuiTicket(active.id);
        if (cancelled) return;
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const next = new WebSocket(`${protocol}//${window.location.host}/api/phanthy/gui/sessions/${encodeURIComponent(active.id)}/stream?ticket=${encodeURIComponent(ticket)}`);
        socketRef.current = next;
        next.onmessage = (event) => {
          if (cancelled) return;
          try {
            const value = JSON.parse(String(event.data)) as PhanthyGuiMessage;
            if (value.type === "connected" && modelId) {
              next.send(JSON.stringify({ type: "set_runtime_config", providerId: null, modelId }));
              setConnected(true);
            }
            if (value.type === "user_message_ack" && value.accepted === false && typeof value.error === "string") setError(value.error);
            if (value.type === "error" && typeof value.message === "string") setError(value.message);
            if (value.type === "message_complete" || value.type === "session_transcript_changed") {
              void api.phanthyGuiMessages(active.id).then((history) => {
                if (!cancelled) setMessages(history.messages);
              }).catch((e) => { if (!cancelled) setError((e as Error).message); });
            } else if (value.type !== "runtime_update") {
              setMessages((current) => [...current.slice(-199), value]);
            }
          } catch { /* ignore malformed events */ }
        };
        next.onerror = () => { if (!cancelled) { setConnected(false); setError("官方 GUI 会话连接中断"); } };
        next.onclose = () => { if (!cancelled) setConnected(false); if (!cancelled && socketRef.current === next) socketRef.current = null; };
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
    };
    void open();
    return () => { cancelled = true; if (socketRef.current) socketRef.current.close(); socketRef.current = null; };
  }, [active?.id]);

  useEffect(() => {
    const socket = socketRef.current;
    if (!connected || !socket || socket.readyState !== WebSocket.OPEN || !modelId) return;
    socket.send(JSON.stringify({ type: "set_runtime_config", providerId: null, modelId }));
  }, [connected, modelId]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null); setNotice(null);
    try {
      const session = await api.phanthyGuiCreateSession(workDir.trim() ? { workDir: workDir.trim(), workspaceKind: "space" } : {});
      setWorkDir(""); setActive(session); await load(); setNotice("官方 GUI 会话已创建，正在连接会话协议。");
    } catch (e) { setError((e as Error).message); }
  };

  const send = (event: React.FormEvent) => {
    event.preventDefault();
    const text = prompt.trim();
    const socket = socketRef.current;
    if (!text || !active || !socket || !connected || socket.readyState !== WebSocket.OPEN) { setError("官方 GUI 会话尚未连接"); return; }
    socket.send(JSON.stringify({ type: "user_message", content: text, clientMessageId: clientMessageId() }));
    setPrompt(""); setError(null); setNotice("消息已交给官方 GUI 会话。");
  };

  const remove = async () => {
    if (!active || !window.confirm(`确定删除官方 GUI 会话「${active.title ?? active.id}」？`)) return;
    try { await api.phanthyGuiDeleteSession(active.id); setActive(null); await load(); setNotice("官方 GUI 会话已删除。"); }
    catch (e) { setError((e as Error).message); }
  };

  return <section className="stack">
    <div className="panel">
      <div className="panel-head"><div><h3>PhanthyWork 官方 GUI 桥接</h3><p className="muted small">只转发官方桌面 sidecar 已使用的本机会话 REST/WS 协议；不读取凭据、不提取进程内存、不伪造上游鉴权。</p></div>
        <div className="row">{status ? <span className={`badge ${status.ready ? "running" : "starting"}`}>{status.ready ? "sidecar 在线" : "sidecar 离线"}</span> : null}<button className="secondary small" onClick={() => void load()}>刷新</button></div>
      </div>
      {loadError ? <p className="error-text">状态读取失败：{loadError}</p> : null}
      {status ? <p className="muted small">版本：{status.version} · 回环地址：<span className="mono">{status.baseUrl}</span>{status.issues?.length ? ` · ${status.issues.join("；")}` : ""}</p> : <p className="muted">正在读取官方 GUI sidecar…</p>}
    </div>
    <div className="panel">
      <div className="panel-head"><div><h3>官方 GUI 会话</h3><p className="muted small">工作目录交给官方 GUI 处理；请只选择可授权给该官方客户端读取的目录。</p></div></div>
      <form className="row wrap" onSubmit={(event) => void create(event)}>
        <input value={workDir} onChange={(event) => setWorkDir(event.target.value)} placeholder="工作目录（可选，例如 F:/token管理工厂/platform）" aria-label="Phanthy GUI 工作目录" maxLength={1024} />
        <select value={modelId} onChange={(event) => setModelId(event.target.value)} aria-label="Phanthy 官方模型" disabled={!models.length}>
          {models.map((model) => <option key={model.id} value={model.id}>{model.name ?? model.id}{model.recommended ? " · 推荐" : ""}{model.tier ? ` · ${model.tier}` : ""}</option>)}
        </select>
        <button type="submit" disabled={!status?.ready || !modelId}>创建官方会话</button>
      </form>
      {error ? <p className="error-text" role="alert">{error}</p> : null}{notice ? <p className="notice">{notice}</p> : null}
      <div className="row wrap">
        {(status?.sessions ?? []).map((session) => <button key={session.id} className={active?.id === session.id ? "" : "secondary"} onClick={() => setActive(session)}>{session.title ?? session.id} · {session.runtimeModelId ?? "默认模型"}</button>)}
        {!status?.sessions.length ? <span className="muted small">还没有由本桥接创建的会话。</span> : null}
        {active ? <button className="danger small" onClick={() => void remove()}>删除会话</button> : null}
      </div>
    </div>
    {active ? <div className="panel">
      <div className="panel-head"><div><h3>{active.title ?? active.id}</h3><p className="muted small mono">{active.id} · {active.workDir ?? "未指定工作目录"}</p></div></div>
      <div className="panel acp-output" aria-live="polite">{messages.length ? messages.map((item, index) => <pre key={`${eventLabel(item)}-${index}`}><strong>{eventLabel(item)}</strong>{messageText(item) ? ` · ${messageText(item)}` : ` · ${JSON.stringify(item)}`}</pre>) : <span className="muted">等待官方 GUI 会话事件…</span>}</div>
      <form className="row wrap" onSubmit={(event) => void send(event)}>
        <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="发送给官方 GUI 会话…" aria-label="Phanthy GUI 消息" rows={3} maxLength={24000} />
        <button type="submit" disabled={!prompt.trim() || !connected}>发送消息</button>
      </form>
    </div> : null}
  </section>;
}
