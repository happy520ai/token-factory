import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  api,
  type CCodeClientMessage,
  type CCodeServerEvent,
  type CCodeSessionSummary,
  type CCodeStatus,
} from "./api.js";

/** 与服务端 parseCCodeSize 对齐的终端尺寸边界。 */
const SIZE_LIMITS = { minCols: 20, maxCols: 300, minRows: 5, maxRows: 120 };

type TerminalPhase = "connecting" | "ready" | "closed";

function formatTime(value: number): string {
  return new Date(value).toLocaleTimeString();
}

/**
 * CCode 官方 CLI 托管终端页。
 *
 * 挂载时只读取托管状态（不创建会话、不发起任何模型请求）；创建会话、连接托管账号、
 * 打开终端都由用户显式点击触发。终端走「单次票据 + 同源 cookie」的 WebSocket，
 * 与官方 UI 一致，不经过网关转发。
 */
export interface CCodePanelApi {
  ccodeStatus: typeof api.ccodeStatus;
  ccodeConnect: typeof api.ccodeConnect;
  ccodeCreateSession: typeof api.ccodeCreateSession;
  ccodeTicket: typeof api.ccodeTicket;
  ccodeStopSession: typeof api.ccodeStopSession;
  terminalPath?: string;
}

export default function CCodePanel({
  clientApi = api,
  pageTitle = "CCode 官方 CLI",
  description = "官方 CLI 在服务端受控 PTY 中运行，输出自动脱敏。",
  allowConnectMode = true,
}: {
  clientApi?: CCodePanelApi;
  pageTitle?: string;
  description?: string;
  allowConnectMode?: boolean;
}) {
  const [status, setStatus] = useState<CCodeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<"open" | "connect">("open");
  const [open, setOpen] = useState<CCodeSessionSummary | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await clientApi.ccodeStatus());
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [clientApi]);

  // 挂载读取一次 + 轻量轮询保持会话列表新鲜；失败时保留上次快照。
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const refresh = useCallback(() => void load(), [load]);

  const act = async (key: string, task: () => Promise<unknown>, message: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await task();
      await load();
      setNotice(message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const createSession = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy("create");
    setError(null);
    setNotice(null);
    try {
      const session = await clientApi.ccodeCreateSession({
        cols: 80,
        rows: 24,
        title: title.trim() || undefined,
        mode: allowConnectMode ? mode : "open",
      });
      setTitle("");
      setOpen(session);
      setNotice(`会话「${session.title}」已创建，终端在下方打开。`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const connectManaged = () =>
    act("connect", () => clientApi.ccodeConnect(), "托管账号已连接，可以创建会话了。");

  const stopSession = async (session: CCodeSessionSummary) => {
    if (!window.confirm(`确定结束会话「${session.title}」？已产生的输出会保留在回放里。`)) return;
    await act(`stop:${session.id}`, () => clientApi.ccodeStopSession(session.id), `已结束会话「${session.title}」。`);
  };

  const sessions = status?.sessions ?? [];
  const needsConnect = Boolean(status && (!status.configured || !status.managedAccount));
  // mode=open 要求完整就绪；mode=connect 只要求 CLI 与终端可用——首次接入正是靠它
  // 启动官方 UI 让用户手动信任工作区，不能用 ready 卡死（否则永远无法完成首次信任）。
  const canCreate = status
    ? mode === "open"
      ? status.ready
      : status.installed && status.terminalInstalled
    : false;

  return (
    <section className="stack">
      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>{pageTitle}</h3>
            <p className="muted small">{description}</p>
          </div>
          <div className="row">
            {status ? (
              <span className={`badge ${status.ready ? "running" : "starting"}`}>
                {status.ready ? "就绪" : "未就绪"}
              </span>
            ) : null}
            <button className="secondary small" disabled={busy !== null} onClick={refresh}>
              刷新
            </button>
          </div>
        </div>
        {loadError ? <p className="error-text">状态读取失败：{loadError}</p> : null}
        {status ? (
          <>
            <dl className="kv">
              <dt>CLI 版本 / 模型</dt>
              <dd className="mono">
                {status.version || "—"} · {status.model || "—"}
              </dd>
              <dt>托管账号</dt>
              <dd>{status.managedAccount ? status.managedAccount.label : "未配置"}</dd>
              <dt>安装状态</dt>
              <dd>
                {status.installed ? "CLI 已安装" : "CLI 未安装"} ·{" "}
                {status.terminalInstalled ? "终端就绪" : "终端不可用"}
              </dd>
              <dt>并发限制</dt>
              <dd>
                最多 {status.limits.maxSessions} 个会话 · 空闲 {status.limits.idleMinutes} 分钟自动结束
              </dd>
              <dt>HOME / 工作区</dt>
              <dd className="mono">
                {status.home || "—"} · {status.workspace || "—"}
              </dd>
            </dl>
            {status.issues.length ? (
              <ul className="ccode-issues">
                {status.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            ) : null}
            {allowConnectMode && needsConnect ? (
              <div className="row">
                <button disabled={busy !== null} onClick={() => void connectManaged()}>
                  {busy === "connect" ? "连接中…" : "连接托管账号"}
                </button>
                <span className="muted small">
                  首次接入请先用下方 connect 会话亲自确认信任工作区，再点这里连接（官方 UI 自动导入已托管
                  Key）；连接期间不能存在运行中的会话。
                </span>
              </div>
            ) : null}
          </>
        ) : (
          <div className="muted">加载中…</div>
        )}
        {error ? <p className="error-text">{error}</p> : null}
        {notice ? <p className="notice">{notice}</p> : null}
      </div>

      <div className="panel">
        <div className="panel-head">
          <div>
            <h3>会话</h3>
            <p className="muted small">
              新会话以 80×24 启动，打开终端后自动适配窗口；同一会话最多在两个终端窗口中打开。
            </p>
          </div>
        </div>
        <form className="row wrap" onSubmit={(event) => void createSession(event)}>
          <input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="会话名称（可选）"
            aria-label="会话名称"
            maxLength={60}
          />
          {allowConnectMode ? <select
            value={mode}
            onChange={(event) => setMode(event.target.value === "connect" ? "connect" : "open")}
            aria-label="启动模式"
          >
            <option value="open">打开新对话</option>
            <option value="connect">配置 / 信任工作区（connect）</option>
          </select> : null}
          <button type="submit" disabled={busy !== null || !canCreate}>
            {busy === "create" ? "创建中…" : "创建会话"}
          </button>
        </form>
        {allowConnectMode && mode === "connect" ? (
          <p className="muted small">
            首次接入：CLI / 终端可用即可创建 connect 会话（不需要 Key）。遇到官方 UI 的「信任工作区」提示时，
            请亲自确认信任；结束该会话后，再到上方点击「连接托管账号」，官方 UI 会自动导入已托管的
            Key（无 Key 时返回本页）。
          </p>
        ) : null}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>状态</th>
                <th>创建时间</th>
                <th>最近活动</th>
                <th>尺寸</th>
                <th>退出码</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((session) => (
                <tr key={session.id}>
                  <td>{session.title}</td>
                  <td>
                    <span className={`badge ${session.status === "running" ? "running" : "stopped"}`}>
                      {session.status === "running" ? "运行中" : "已退出"}
                    </span>
                  </td>
                  <td className="small">{new Date(session.createdAt).toLocaleString()}</td>
                  <td className="small">{formatTime(session.lastActivityAt)}</td>
                  <td className="small mono">
                    {session.cols}×{session.rows}
                  </td>
                  <td className="small">{session.exitCode === null ? "—" : session.exitCode}</td>
                  <td className="right">
                    <span className="row">
                      <button className="secondary small" onClick={() => setOpen(session)}>
                        {session.status === "running" ? "打开终端" : "查看回放"}
                      </button>
                      {session.status === "running" ? (
                        <button
                          className="danger small"
                          disabled={busy !== null}
                          onClick={() => void stopSession(session)}
                        >
                          结束
                        </button>
                      ) : null}
                    </span>
                  </td>
                </tr>
              ))}
              {sessions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">
                    还没有会话；托管账号就绪后点击上方「创建会话」。
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </div>

      {open ? (
        <CCodeTerminal key={open.id} session={open} onClose={() => setOpen(null)} onChanged={refresh} clientApi={clientApi} terminalPath={clientApi.terminalPath} clientLabel={pageTitle} />
      ) : null}
    </section>
  );
}

/**
 * 单个会话的交互终端：xterm.js + 单次票据 WebSocket。
 *
 * 生命周期：组件挂载时创建 xterm 实例并立即申请票据建立连接；断开/重连只重建
 * WebSocket（服务端会重发 replay）；卸载时释放 socket 与 xterm。会话切换由父组件
 * 通过 key 重新挂载完成。
 */
function CCodeTerminal({
  session,
  onClose,
  onChanged,
  clientApi,
  terminalPath = "/api/ccode",
  clientLabel = "CLI",
}: {
  session: CCodeSessionSummary;
  onClose: () => void;
  onChanged: () => void;
  clientApi: CCodePanelApi;
  terminalPath?: string;
  clientLabel?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const generationRef = useRef(0);
  const lastSizeRef = useRef({ cols: 0, rows: 0 });
  /** 只有收到 ready 且会话在运行时才允许发送输入/resize，回放视图保持只读。 */
  const liveRef = useRef(false);
  const [phase, setPhase] = useState<TerminalPhase>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [exited, setExited] = useState(session.status === "exited");
  const [stopping, setStopping] = useState(false);
  const [retry, setRetry] = useState(0);

  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  const send = useCallback((message: CCodeClientMessage) => {
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  /** 适配容器尺寸并把新的 cols/rows 同步给服务端（超出服务端边界时跳过）。 */
  const syncSize = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit || !liveRef.current) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    const { cols, rows } = term;
    const last = lastSizeRef.current;
    if (cols === last.cols && rows === last.rows) return;
    if (
      cols < SIZE_LIMITS.minCols ||
      cols > SIZE_LIMITS.maxCols ||
      rows < SIZE_LIMITS.minRows ||
      rows > SIZE_LIMITS.maxRows
    ) {
      return;
    }
    lastSizeRef.current = { cols, rows };
    sendRef.current({ type: "resize", cols, rows });
  }, []);

  const syncSizeRef = useRef(syncSize);
  useEffect(() => {
    syncSizeRef.current = syncSize;
  }, [syncSize]);

  // xterm 实例只在组件挂载期间存在一次；重连不重建实例，输出由服务端 replay 补齐。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontSize: 12,
      fontFamily: '"Cascadia Code", Consolas, monospace',
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: "#0a0c10" },
      disableStdin: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.onData((data) => {
      if (liveRef.current) sendRef.current({ type: "input", data });
    });
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    const observer = new ResizeObserver(() => syncSizeRef.current());
    observer.observe(host);
    return () => {
      observer.disconnect();
      generationRef.current += 1;
      socketRef.current?.close();
      socketRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // 每次挂载/重连：申请单次票据（30 秒有效）→ 建立 WebSocket → 等待 ready + replay。
  useEffect(() => {
    let cancelled = false;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    liveRef.current = false;
    if (termRef.current) termRef.current.options.disableStdin = true;
    lastSizeRef.current = { cols: 0, rows: 0 };
    setPhase("connecting");
    setError(null);
    setExitCode(null);
    setExited(session.status === "exited");
    termRef.current?.reset();

    const openSocket = async () => {
      try {
        const { ticket } = await clientApi.ccodeTicket(session.id);
        if (cancelled || generation !== generationRef.current) return;
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(
          `${protocol}//${window.location.host}${terminalPath}/sessions/${session.id}/terminal?ticket=${encodeURIComponent(ticket)}`,
        );
        socketRef.current = socket;
        socket.onmessage = (event) => {
          if (cancelled || generation !== generationRef.current) return;
          let message: CCodeServerEvent;
          try {
            message = JSON.parse(String(event.data)) as CCodeServerEvent;
          } catch {
            return;
          }
          const term = termRef.current;
          if (message.type === "ready") {
            const running = message.session.status === "running";
            liveRef.current = running;
            if (term) term.options.disableStdin = !running;
            setExited(!running);
            setExitCode(message.session.exitCode);
            setPhase(running ? "ready" : "closed");
            syncSizeRef.current();
          } else if (message.type === "output") {
            term?.write(message.data);
          } else if (message.type === "exit") {
            liveRef.current = false;
            if (term) term.options.disableStdin = true;
            setExitCode(message.exitCode);
            setExited(true);
            setPhase("closed");
            onChangedRef.current();
            socket.close(1000);
          } else if (message.type === "error") {
            liveRef.current = false;
            if (term) term.options.disableStdin = true;
            setError(message.message);
            setPhase("closed");
            socket.close(1000);
          }
        };
        socket.onerror = () => {
          if (cancelled || generation !== generationRef.current) return;
          setError("终端连接中断");
        };
        socket.onclose = () => {
          if (cancelled || generation !== generationRef.current) return;
          liveRef.current = false;
          if (termRef.current) termRef.current.options.disableStdin = true;
          if (socketRef.current === socket) socketRef.current = null;
          setPhase("closed");
        };
      } catch (e) {
        if (cancelled || generation !== generationRef.current) return;
        setError((e as Error).message);
        setPhase("closed");
      }
    };

    void openSocket();
    return () => {
      cancelled = true;
      socketRef.current?.close();
      if (socketRef.current) socketRef.current = null;
    };
  }, [clientApi, session.id, terminalPath, retry]);

  const stop = async () => {
    if (!window.confirm(`确定结束会话「${session.title}」？`)) return;
    setStopping(true);
    try {
      await clientApi.ccodeStopSession(session.id);
      onChangedRef.current();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStopping(false);
    }
  };

  const closedByExit = exited;
  const phaseLabel =
    phase === "connecting" ? "连接中…" : phase === "ready" ? "已连接" : closedByExit ? "已结束" : "已断开";

  return (
    <div className="panel ccode-terminal">
      <div className="panel-head">
        <div>
          <h3>{clientLabel} 终端 · {session.title}</h3>
          <p className="muted small mono">
            {session.id.slice(0, 8)}… · {phaseLabel}
            {closedByExit && exitCode !== null ? ` · 退出码 ${exitCode}` : ""}
          </p>
        </div>
        <div className="row">
          {phase === "closed" && !closedByExit ? (
            <button className="secondary small" onClick={() => setRetry((value) => value + 1)}>
              重连
            </button>
          ) : null}
          {!closedByExit ? (
            <button className="danger small" disabled={stopping} onClick={() => void stop()}>
              结束会话
            </button>
          ) : null}
          <button className="secondary small" onClick={onClose}>
            关闭视图
          </button>
        </div>
      </div>
      {error ? <p className="error-text">{error}</p> : null}
      <div ref={hostRef} className="ccode-term-host" aria-label="CCode 终端" />
      <p className="muted small">
        关闭视图不会结束会话；会话在服务端继续运行，可随时重新打开。回放视图为只读，输入内容不写入前端日志。
      </p>
    </div>
  );
}
