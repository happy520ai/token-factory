import { useEffect, useRef, useState } from "react";
import { api } from "./api.js";

interface Props { onClose(): void; onComplete?(): void | Promise<void> }

export default function SmsLoginPanel({ onClose, onComplete }: Props) {
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [sentPhone, setSentPhone] = useState("");
  const [msgid, setMsgid] = useState<string | undefined>();
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState<"send" | "verify" | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const running = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previousFocus = document.activeElement;
    closeButton.current?.focus();
    return () => { if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus(); };
  }, []);
  useEffect(() => {
    if (!cooldown) return;
    const timer = setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const sendCode = async () => {
    if (running.current || cooldown || done) return;
    const target = phone.trim();
    if (!/^\+?\d{6,15}$/.test(target)) { setError("请输入有效手机号（不含空格）"); return; }
    running.current = true;
    setBusy("send"); setError(null); setNotice(null);
    try {
      const result = await api.loomySmsSend(target);
      const value = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : result;
      setMsgid(typeof value.msgid === "string" ? value.msgid : undefined);
      setSentPhone(target); setCode(""); setCooldown(60);
      setNotice("短信已发送，请输入收到的验证码。不会自动重发短信。");
    } catch (cause) { setError((cause as Error).message); }
    finally { running.current = false; setBusy(null); }
  };
  const verify = async () => {
    if (running.current || done) return;
    if (!sentPhone || sentPhone !== phone.trim()) { setError("请先向当前手机号发送验证码"); return; }
    if (!/^\d{4,8}$/.test(code.trim())) { setError("请输入 4–8 位短信验证码"); return; }
    running.current = true;
    setBusy("verify"); setError(null); setNotice(null);
    try {
      await api.loomySmsVerify({ phone: sentPhone, code: code.trim(), ...(msgid ? { msgid } : {}), ...(name.trim() ? { name: name.trim() } : {}) });
      setDone(true); setCode(""); setPhone(""); setSentPhone(""); setMsgid(undefined);
      setNotice("登录完成，账号已提交入池。");
      try { await onComplete?.(); } catch { setNotice("登录完成；列表刷新失败，请稍后手动刷新。"); }
    } catch (cause) { setError((cause as Error).message); }
    finally { running.current = false; setBusy(null); }
  };

  return (
    <div className="web-login-overlay">
      <section className="panel web-login-dialog sms-login-dialog" role="dialog" aria-modal="true" aria-label="Loomy 短信登录">
        <div className="panel-head"><h3>Loomy · 短信登录</h3><button ref={closeButton} type="button" className="secondary" onClick={onClose}>关闭</button></div>
        <p className="muted small">仅使用你自己的手机号。点击“发送验证码”会发送真实短信；平台不会自动发送或重试。</p>
        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {notice ? <p className="notice" role="status">{notice}</p> : null}
        {!done ? <form className="stack" onSubmit={(event) => { event.preventDefault(); void verify(); }}>
          <label className="field">手机号<input type="tel" inputMode="tel" autoComplete="tel" maxLength={16} value={phone} disabled={busy !== null} onChange={(event) => { setPhone(event.target.value); setSentPhone(""); setMsgid(undefined); setCode(""); }} /></label>
          <button type="button" className="secondary" disabled={busy !== null || cooldown > 0 || !phone.trim()} onClick={() => void sendCode()}>{cooldown ? `${cooldown} 秒后可重发` : busy === "send" ? "发送中…" : "发送验证码（真实短信）"}</button>
          <label className="field">验证码<input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} disabled={busy !== null || !sentPhone} onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} /></label>
          <label className="field">账号名称（可选）<input maxLength={80} value={name} disabled={busy !== null} onChange={(event) => setName(event.target.value)} /></label>
          <button type="submit" disabled={busy !== null || !sentPhone || !code}>{busy === "verify" ? "登录中…" : "验证并入池"}</button>
        </form> : null}
      </section>
    </div>
  );
}
