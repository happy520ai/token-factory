import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { api, type WebLoginSession } from "./api.js";

interface Props {
  providerId: string;
  label: string;
  onClose(): void;
  onComplete?(): void | Promise<void>;
}

const TERMINAL = new Set(["complete", "cancelled", "expired", "error"]);
const KEYS = new Set(["Backspace", "Delete", "Tab", "Shift+Tab", "Enter", "Escape", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Control+a", "Meta+a", "Shift+ArrowLeft", "Shift+ArrowRight", "Shift+Home", "Shift+End"]);

export default function WebLoginPanel({ providerId, label, onClose, onComplete }: Props) {
  const [session, setSession] = useState<WebLoginSession | null>(null);
  const [frame, setFrame] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);
  const [completing, setCompleting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(Date.now());
  const current = useRef<WebLoginSession | null>(null);
  const callbacks = useRef({ onClose, onComplete });
  callbacks.current = { onClose, onComplete };
  const image = useRef<HTMLImageElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const frameUrl = useRef<string | null>(null);
  const mounted = useRef(false);
  const verifying = useRef(false);
  const completed = useRef(false);
  const inputQueue = useRef(Promise.resolve());
  const queued = useRef(0);
  const lastMove = useRef(0);

  const update = (next: WebLoginSession) => {
    if (!mounted.current || (verifying.current && next.status === "pending")) return;
    current.current = next;
    setSession(next);
    if (next.status === "complete" && !completed.current) {
      completed.current = true;
      setText("");
      setError(null);
      setNotice(next.syncPending ? "账号已入池；列表同步稍有延迟，可稍后刷新。" : "授权完成，账号已入池。该隔离窗口的浏览器数据已清理。");
      void Promise.resolve().then(() => callbacks.current.onComplete?.()).catch(() => {
        if (mounted.current) setNotice("账号已入池；列表刷新失败，请稍后手动刷新。");
      });
    }
  };

  useEffect(() => {
    let stopped = false;
    let created: WebLoginSession | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    mounted.current = true;
    current.current = null;
    completed.current = false;
    verifying.current = false;
    setStarting(true);
    setCompleting(false);
    setSession(null);
    setFrame(null);
    setText("");
    setError(null);
    setNotice(null);
    const previousFocus = document.activeElement;
    closeButton.current?.focus();
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const leaving = () => {
      const target = current.current;
      if (target && !TERMINAL.has(target.status)) navigator.sendBeacon(`/api/onboard/browser/${encodeURIComponent(target.id)}/cancel`, new Blob(["{}"], { type: "application/json" }));
    };
    window.addEventListener("pagehide", leaving);
    const poll = async () => {
      if (stopped || !created) return;
      try {
        const status = await api.webLoginStatus(created.id);
        if (stopped) return;
        update(status);
        if (TERMINAL.has(status.status)) return;
        controller = new AbortController();
        const response = await fetch(`/api/onboard/browser/${encodeURIComponent(created.id)}/frame`, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error("暂时无法读取授权画面，正在重试…");
        const blob = await response.blob();
        if (stopped || TERMINAL.has(current.current?.status ?? "")) return;
        const next = URL.createObjectURL(blob);
        if (frameUrl.current) URL.revokeObjectURL(frameUrl.current);
        frameUrl.current = next;
        setFrame(next);
      } catch (cause) {
        if (!stopped && !TERMINAL.has(current.current?.status ?? "")) setError((cause as Error).message);
      } finally {
        if (!stopped && !TERMINAL.has(current.current?.status ?? "")) timer = setTimeout(() => void poll(), 650);
      }
    };
    void (async () => {
      try {
        const caps = await api.webLoginCapabilities();
        if (stopped) return;
        if (!caps.available) throw new Error(caps.reason || "服务端浏览器暂不可用");
        if (!caps.providers.some((item) => item.id === providerId)) throw new Error("此提供商尚未启用隔离窗口授权");
        created = await api.webLoginStart(providerId);
        if (stopped) { await api.webLoginCancel(created.id).catch(() => undefined); return; }
        update(created);
        void poll();
      } catch (cause) { if (!stopped) setError((cause as Error).message); }
      finally { if (!stopped) setStarting(false); }
    })();
    return () => {
      stopped = true;
      mounted.current = false;
      clearInterval(clock);
      window.removeEventListener("pagehide", leaving);
      if (timer) clearTimeout(timer);
      controller?.abort();
      if (frameUrl.current) URL.revokeObjectURL(frameUrl.current);
      frameUrl.current = null;
      if (created && !TERMINAL.has(current.current?.status ?? "")) void api.webLoginCancel(created.id).catch(() => undefined);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [providerId, attempt]);

  const send = (input: Record<string, unknown>): Promise<void> => {
    const target = current.current;
    if (!target || target.status !== "pending" || verifying.current) return Promise.resolve();
    if (queued.current >= 12 && input.type !== "up") {
      if (input.type !== "move") setError("窗口操作较快，请稍候再试");
      return Promise.resolve();
    }
    queued.current++;
    const operation = inputQueue.current.then(async () => {
      if (!mounted.current || current.current?.id !== target.id || current.current.status !== "pending") return;
      await api.webLoginInput(target.id, input);
    }).catch((cause) => { if (mounted.current) setError((cause as Error).message); })
      .finally(() => { queued.current--; });
    inputQueue.current = operation;
    return operation;
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    const element = image.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 720 : 1;
      void sendRef.current({ type: "scroll", deltaX: Math.max(-4096, Math.min(4096, event.deltaX * unit)), deltaY: Math.max(-4096, Math.min(4096, event.deltaY * unit)) });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [Boolean(frame)]);

  const pointer = (event: PointerEvent<HTMLImageElement>, type: "down" | "move" | "up") => {
    event.preventDefault();
    if (type === "move") {
      if (Date.now() - lastMove.current < 80 || queued.current > 2) return;
      lastMove.current = Date.now();
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const viewport = current.current?.viewport;
    if (!viewport || bounds.width <= 0 || bounds.height <= 0) return;
    if (type === "down") { event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); }
    if (type === "up" && event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    void send({ type, x: Math.min(viewport.width - 1, Math.max(0, Math.floor((event.clientX - bounds.left) / bounds.width * viewport.width))), y: Math.min(viewport.height - 1, Math.max(0, Math.floor((event.clientY - bounds.top) / bounds.height * viewport.height))) });
  };
  const keyDown = (event: KeyboardEvent<HTMLImageElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
    const key = event.key === " " ? "Space" : event.key;
    const combo = `${event.ctrlKey ? "Control+" : event.metaKey ? "Meta+" : ""}${event.shiftKey ? "Shift+" : ""}${event.ctrlKey || event.metaKey ? key.toLowerCase() : key}`;
    event.preventDefault();
    event.stopPropagation();
    if (key === "Escape") closeButton.current?.focus();
    if (KEYS.has(combo)) void send({ type: "key", key: combo });
    else if (!event.ctrlKey && !event.metaKey && !event.altKey && key.length === 1) void send({ type: "text", text: key });
  };
  const complete = async () => {
    const target = current.current;
    if (!target || verifying.current) return;
    verifying.current = true;
    setCompleting(true);
    setError(null);
    try {
      await inputQueue.current;
      const result = await api.webLoginComplete(target.id);
      verifying.current = false;
      update(result);
    } catch (cause) {
      if (mounted.current && current.current?.status !== "complete") setError((cause as Error).message);
    } finally { verifying.current = false; if (mounted.current) setCompleting(false); }
  };
  const pending = session?.status === "pending" && !completing;
  const remaining = session ? Math.max(0, Math.ceil((session.expiresAt - now) / 1000)) : 0;

  return (
    <div className="web-login-overlay">
      <section className="panel web-login-dialog" role="dialog" aria-modal="true" aria-label={`${label}隔离授权窗口`}>
        <div className="panel-head">
          <div><h3>{label} · 网页授权</h3><p className="muted small">仅本次会话使用的服务端浏览器；关闭、完成或过期后清理，不读取你电脑上的浏览器资料。</p></div>
          <button ref={closeButton} type="button" className="secondary" onClick={() => callbacks.current.onClose()}>关闭窗口</button>
        </div>
        <p className="muted small">在下方官方页面手动完成登录、扫码和验证码，再点击“完成授权”。不要在控制台粘贴 Cookie 或 Token；画面内按 Esc 可返回关闭按钮。{session?.hostname ? ` 当前站点：${session.hostname}` : ""}{session && !TERMINAL.has(session.status) ? ` · 剩余 ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}` : ""}</p>
        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {notice ? <p className="notice" role="status">{notice}</p> : null}
        {starting ? <p role="status">正在打开官方授权页面…</p> : null}
        {session && !TERMINAL.has(session.status) ? (
          <>
            {frame ? <img ref={image} className="web-login-screen" src={frame} alt="官方授权页面；点击输入框后输入，拖动或滚动以操作" tabIndex={0} draggable={false}
              onPointerDown={(event) => pointer(event, "down")} onPointerMove={(event) => pointer(event, "move")} onPointerUp={(event) => pointer(event, "up")} onPointerCancel={(event) => pointer(event, "up")}
              onKeyDown={keyDown} onContextMenu={(event) => event.preventDefault()}
              onPaste={(event) => { event.preventDefault(); const value = event.clipboardData.getData("text"); if (value && value.length <= 2048 && !/[\u0000-\u001f\u007f]/.test(value)) void send({ type: "text", text: value }); }} /> : <p className="muted">正在读取授权画面…</p>}
            <form className="row" onSubmit={(event) => { event.preventDefault(); const value = text; setText(""); if (value && !/[\u0000-\u001f\u007f]/.test(value)) void send({ type: "text", text: value }); }}>
              <label className="field">中文或移动端输入（先点击上方页面中的目标输入框）<input type="password" autoComplete="off" spellCheck={false} maxLength={2048} value={text} disabled={!pending} onChange={(event) => setText(event.target.value)} placeholder="每次输入一项，发送后立即清空" /></label>
              <button type="submit" className="secondary" disabled={!pending || !text}>发送到当前输入框</button>
              <button type="button" className="secondary" disabled={!pending} onClick={() => void send({ type: "key", key: "Enter" })}>回车</button>
              <button type="button" disabled={!pending} onClick={() => void complete()}>{completing || session.status === "verifying" ? "正在确认入池…" : "完成授权"}</button>
            </form>
          </>
        ) : null}
        {session?.status === "expired" ? <p className="muted">授权窗口已过期，浏览器数据已清理。</p> : null}
        {session?.status === "cancelled" ? <p className="muted">授权已取消。</p> : null}
        {!starting && (!session || session.status === "expired" || session.status === "error") ? <button type="button" className="secondary" onClick={() => setAttempt((value) => value + 1)}>重新打开授权窗口</button> : null}
      </section>
    </div>
  );
}
