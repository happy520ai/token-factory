import { useEffect, useRef, useState } from "react";
import { api, type QuworkDailyCheckin, type QuworkManagedRecord } from "./api.js";

type CaptchaInstance = { destroy?: () => void };
type CaptchaWindow = Window & {
  AliyunCaptchaConfig?: { region: string; prefix: string };
  initAliyunCaptcha?: (options: Record<string, unknown>) => void;
};
const captchaWindow = window as CaptchaWindow;
let sdkLoading: Promise<void> | null = null;

function loadSdk(): Promise<void> {
  if (captchaWindow.initAliyunCaptcha) return Promise.resolve();
  if (sdkLoading) return sdkLoading;
  sdkLoading = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/api/onboard/quwork/captcha-sdk.js";
    script.async = true;
    const fail = () => {
      script.remove();
      sdkLoading = null;
      reject(new Error("官方验证组件加载失败，请检查 QuWork 安装后重试"));
    };
    script.onload = () => captchaWindow.initAliyunCaptcha ? resolve() : fail();
    script.onerror = fail;
    document.body.appendChild(script);
  });
  return sdkLoading;
}

function date(value: number | null) {
  return value ? new Date(value).toLocaleString() : "—";
}

function day(value: number | null) {
  return value ? new Date(value).toLocaleDateString() : "—";
}

/** 每日签到的状态文案与徽标配色。claimed 是最近一次检查的结论，停机或暂停跨天后可能已陈旧，故不称「今日」。 */
function checkinLabel(checkin: QuworkDailyCheckin | undefined) {
  if (!checkin) return { text: "等待首次检查", tone: "" };
  switch (checkin.status) {
    case "claimed": return { text: "上次检查已签到", tone: "running" };
    case "pending": return { text: "等待首次检查", tone: "starting" };
    case "wechat_required": return { text: "需微信绑定", tone: "starting" };
    case "unavailable": return { text: "暂不可用", tone: "stopped" };
    case "error": return { text: "签到出错", tone: "failed" };
    default: return { text: "等待首次检查", tone: "" };
  }
}

/** 签到状态的补充说明，说明各状态的处置方式。 */
function checkinHint(checkin: QuworkDailyCheckin | undefined) {
  if (!checkin) return "每日签到尚未开始，等待后台首次检查。";
  switch (checkin.status) {
    case "claimed": return "最近一次检查已确认领取；签到日期见下方，当日已领取会自动跳过，不会重复领取。";
    case "pending": return "每日签到尚未开始，等待后台首次检查。";
    case "wechat_required": return "该账号需先在 QuWork 官方客户端绑定微信，绑定后签到才能自动完成。";
    case "unavailable": return "官方暂未提供可用的签到接口，将按计划重试。";
    case "error": return "签到检查失败，后台会按计划自动重试。";
    default: return "每日签到尚未开始，等待后台首次检查。";
  }
}

export default function QuworkManagedPanel({ onChanged }: { onChanged?: () => void | Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<QuworkManagedRecord[]>([]);
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [sent, setSent] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const mounted = useRef(false);
  const generation = useRef(0);
  const instance = useRef<CaptchaInstance | null>(null);
  const lock = useRef(false);
  const until = useRef(0);
  const currentPhone = useRef(phone);
  currentPhone.current = phone;

  const resetCaptcha = () => {
    generation.current++;
    try { instance.current?.destroy?.(); } catch { /* SDK 已销毁时无需再操作。 */ }
    instance.current = null;
    setReady(false);
  };

  const load = async () => {
    try {
      const result = await api.quworkManaged();
      if (mounted.current) setAccounts(result.accounts);
    } catch (value) {
      if (mounted.current) setError((value as Error).message);
    }
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
      try { instance.current?.destroy?.(); } catch { /* 忽略 SDK 清理错误。 */ }
      instance.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    void load();
    const poll = window.setInterval(() => void load(), 15_000);
    const countdown = window.setInterval(() => setCooldown(Math.max(0, Math.ceil((until.current - Date.now()) / 1000))), 1000);
    return () => { window.clearInterval(poll); window.clearInterval(countdown); };
  }, [open]);

  const prepare = async () => {
    const boundPhone = phone.trim();
    if (!/^1[3-9]\d{9}$/.test(boundPhone)) { setError("请输入有效的 11 位手机号"); return; }
    if (lock.current) return;
    lock.current = true;
    setBusy("sdk"); setError(""); setNotice("");
    resetCaptcha();
    const token = generation.current;
    const active = () => mounted.current && token === generation.current;
    try {
      const config = await api.quworkConfig();
      if (!active()) return;
      if (!config.enabled) throw new Error("本机 QuWork 官方验证配置不可用");
      captchaWindow.AliyunCaptchaConfig = { region: config.region, prefix: config.prefix };
      await loadSdk();
      if (!active()) return;
      captchaWindow.initAliyunCaptcha!({
        SceneId: config.sceneId,
        mode: "popup", element: "#quwork-captcha-container", button: "#quwork-send-code", language: "cn",
        getInstance: (value: CaptchaInstance) => {
          if (active()) { instance.current = value; setReady(true); }
          else value.destroy?.();
        },
        success: async (proof: unknown) => {
          if (!active() || lock.current || currentPhone.current.trim() !== boundPhone || until.current > Date.now()) return;
          if (typeof proof !== "string" || !proof) { setError("官方组件未返回验证结果，请重试"); return; }
          lock.current = true;
          setBusy("sms"); setError(""); setSent(false);
          // 仅转发用户刚完成的官方验证结果，不生成或持久化证明。
          try {
            const result = await api.quworkSendCode(boundPhone, proof);
            if (!active()) return;
            until.current = Date.now() + result.cooldownSeconds * 1000;
            setCooldown(result.cooldownSeconds);
            setSent(true);
            setNotice("短信已发送。请输入收到的验证码完成登录；不会自动重发短信。");
          } catch (value) {
            if (active()) { setError((value as Error).message); resetCaptcha(); }
          } finally {
            lock.current = false;
            if (mounted.current) setBusy(null);
          }
        },
        fail: () => { if (active()) setError("官方滑块验证未通过，请手动重试"); },
        onError: () => { if (active()) { setError("官方验证组件出错，请重新加载"); resetCaptcha(); } },
      });
      setNotice("组件加载完成后，请点击「滑块验证并发送短信」；完成验证后会向该手机号发送真实短信。");
    } catch (value) {
      if (active()) setError((value as Error).message);
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const login = async () => {
    if (!sent || !/^\d{4,6}$/.test(code.trim())) { setError("请先发送短信，再输入 4–6 位验证码"); return; }
    if (lock.current) return;
    lock.current = true;
    setBusy("login"); setError("");
    try {
      const { account } = await api.quworkLogin(phone.trim(), code.trim(), name);
      if (!mounted.current) return;
      setCode(""); setPhone(""); setName(""); setSent(false); resetCaptcha();
      setNotice(account.pendingSync ? "会话已加密保存，入池尚未成功；后台将仅重试同步。" : "登录成功，会话已加密托管并同步到账号池。");
      await load();
      try { await onChanged?.(); } catch { setError("托管已保存，但账号页刷新失败，请手动刷新"); }
    } catch (value) {
      if (mounted.current) setError((value as Error).message);
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const toggle = async (account: QuworkManagedRecord) => {
    if (lock.current) return;
    lock.current = true; setBusy(account.id); setError("");
    try { await api.quworkSetEnabled(account.id, !account.enabled); await load(); }
    catch (value) { if (mounted.current) setError((value as Error).message); }
    finally { lock.current = false; if (mounted.current) setBusy(null); }
  };

  return <div className="panel">
    <div className="panel-head">
      <div><h3>QuWork 账号托管</h3><p className="muted small">自有或已授权账号 · 手动官方验证 · 加密会话 · 自动续期 · 每日签到</p></div>
      <button className="secondary small" disabled={busy !== null} aria-expanded={open} onClick={() => {
        if (open) { resetCaptcha(); setSent(false); setCode(""); setPhone(""); }
        setOpen(!open);
      }}>{open ? "收起" : "展开"}</button>
    </div>
    {open ? <div className="stack">
      <p className="muted small">手机号仅用于正常登录，不保存验证码、密码或明文令牌。访问令牌可自动续期，但官方续期不更新模型令牌；模型凭证失效或账号要求验证时，需在这里重新手动登录，不保证永久免登。请保留本机 QuWork 官方客户端安装和设备身份。</p>
      <div className="row wrap">
        <label>手机号 <input type="tel" autoComplete="off" maxLength={11} value={phone} disabled={busy !== null || ready || sent} onChange={(event) => { setPhone(event.target.value); setSent(false); setCode(""); }} /></label>
        <label>名称（可选） <input maxLength={80} value={name} disabled={busy !== null} onChange={(event) => setName(event.target.value)} /></label>
        <button className="secondary" disabled={busy !== null || cooldown > 0} onClick={() => void prepare()}>{busy === "sdk" ? "加载中…" : ready ? "重新加载验证组件" : "加载官方验证组件"}</button>
        <button id="quwork-send-code" disabled={!ready || busy !== null || cooldown > 0}>{cooldown > 0 ? `${cooldown} 秒后可重发` : busy === "sms" ? "发送中…" : "滑块验证并发送短信"}</button>
        <button className="secondary small" disabled={busy !== null} onClick={() => { resetCaptcha(); setSent(false); setCode(""); setPhone(""); }}>更换手机号</button>
      </div>
      <div id="quwork-captcha-container" />
      <div className="row wrap">
        <label>短信验证码 <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} disabled={!sent || busy !== null} onChange={(event) => setCode(event.target.value.replace(/\D/g, ""))} /></label>
        <button disabled={!sent || busy !== null || !/^\d{4,6}$/.test(code)} onClick={() => void login()}>{busy === "login" ? "登录并入池中…" : "登录并托管此账号"}</button>
        <button className="secondary small" disabled={busy !== null} onClick={() => void load()}>刷新托管状态</button>
      </div>
      {notice ? <p className="notice" role="status">{notice}</p> : null}
      {error ? <p className="error-text" role="alert">{error}</p> : null}
      {!accounts.length ? <p className="muted small">尚无托管账号。导入客户端当前账号只入池，不会自动加入此托管列表。</p> : accounts.map((account) => {
        const checkin = account.dailyCheckin;
        const badge = checkinLabel(checkin);
        return <div className="panel" key={account.id}>
        <div className="row wrap"><strong>{account.alias}</strong><span className="muted small">用户 {account.userId}</span>
          <span className="badge">{account.needsLogin ? "需手动重新验证" : !account.enabled ? "已暂停托管" : account.pendingSync ? "待重试入池" : "托管中"}</span>
          <span className={`badge${badge.tone ? ` ${badge.tone}` : ""}`}>签到：{badge.text}</span>
          <button className="secondary small" disabled={busy !== null} onClick={() => void toggle(account)}>{account.enabled ? "暂停托管" : "恢复托管"}</button>
        </div>
        <p className="muted small">访问令牌到期：{date(account.accessTokenExpiresAt)} · 最近续期：{date(account.lastRefreshAt)} · 最近入池：{date(account.lastSyncAt)} · 下次尝试：{date(account.nextAttemptAt)}</p>
        <p className="muted small">签到日期：{day(checkin?.lastClaimedAt ?? null)} · 最后检查：{date(checkin?.lastCheckedAt ?? null)} · 积分：{checkin?.points ?? "—"} · 连续天数：{checkin?.consecutiveDays ?? "—"} · 下次检查：{date(checkin?.nextAttemptAt ?? null)}</p>
        {account.lastError ? <p className="error-text">{account.lastError}</p> : null}
        {checkin?.lastError ? <p className="error-text">签到错误：{checkin.lastError}</p> : null}
        {account.needsLogin ? <p className="muted small">恢复托管不会清除验证要求，请使用此账号的手机号重新完成上述验证。</p> : null}
        <p className="muted small">{checkinHint(checkin)}每日签到由后台自动运行；当天已领取会自动跳过，不会重复领取。{checkin?.status === "wechat_required" ? "微信绑定需在 QuWork 官方客户端手工完成。" : ""}</p>
      </div>;
      })}
      <p className="muted small">每日签到自动运行，当天已领取会自动跳过；需要微信绑定的账号需在 QuWork 官方客户端手工绑定后才会签到成功。</p>
      <p className="muted small">暂停托管会同时停止自动续期、账号池同步与每日签到，但不会禁用账号池中已导入的账号；如需停止调用，请同时在账号池中禁用。</p>
    </div> : null}
  </div>;
}
