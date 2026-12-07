import { useCallback, useEffect, useRef, useState } from "react";
import SmsLoginPanel from "./SmsLoginPanel.js";
import WebLoginPanel from "./WebLoginPanel.js";
import { api, type OnboardStart } from "./api.js";

/**
 * 接入流程的统一启动器。
 *
 * 账号页与福利页共用同一套四种接入方式：
 *   - `oauth`   设备码 / 授权链接，轮询到落库
 *   - `browser` 服务器隔离浏览器窗口（截图 + 键鼠注入）
 *   - `sms`     短信验证码
 *   - `token`   手工粘贴 API Key
 *
 * 之前福利页只认 `oauth`，遇到 browser / sms 的 provider 就永远接不进来；
 * 这里把分支收成一处，两边行为一致。
 */
export interface OnboardLauncherProps {
  /** 引擎支持的 provider id。 */
  providerId: string;
  /** 展示名。 */
  label: string;
  /** 令牌方式：拿到 key 后回调，由调用方落库。 */
  onToken?(token: string): void | Promise<void>;
  /** 接入成功（已落库）时回调。 */
  onComplete?(): void | Promise<void>;
  /** 关闭面板时回调。 */
  onClose?(): void;
}

export type OnboardOutcome = "token" | "oauth" | "browser" | "sms" | "error";

export default function OnboardLauncher({
  providerId,
  label,
  onToken,
  onComplete,
  onClose,
}: OnboardLauncherProps) {
  const [started, setStarted] = useState<OnboardStart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [webLogin, setWebLogin] = useState<{ providerId: string; label: string } | null>(null);
  const [smsLogin, setSmsLogin] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const start = useCallback(async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const result = await api.onboardStart(providerId);
      setStarted(result);
      if (result.mode === "browser") {
        setWebLogin({ providerId, label: result.label || label });
        return;
      }
      if (result.mode === "sms") {
        setSmsLogin(true);
        return;
      }
      if (result.mode === "token") {
        setNotice(`${result.label || label} 使用令牌接入，请粘贴 API Key`);
        return;
      }
      if (!result.authUrl || !result.state) {
        setError("该 Provider 未返回完整授权信息，请稍后重试");
        return;
      }
      const state = result.state;
      const deadline = Date.now() + 10 * 60 * 1000;
      stopPolling();
      timer.current = setInterval(async () => {
        try {
          const status = await api.onboardStatus(state);
          if (status.pending) {
            if (Date.now() > deadline) {
              stopPolling();
              setNotice("授权超时，请重新发起");
            }
            return;
          }
          stopPolling();
          if (status.accountId) {
            setNotice(`接入成功：${status.accountId}`);
            await onComplete?.();
          } else {
            setError(`未完成：${status.error || "未知原因"}`);
          }
        } catch (e) {
          stopPolling();
          setError(`状态查询失败：${(e as Error).message}`);
        }
      }, 2000);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [label, onComplete, providerId, stopPolling]);

  useEffect(() => {
    void start();
  }, [start]);

  const submitToken = async () => {
    const value = tokenInput.trim();
    if (!value) {
      setError("请先粘贴 API Key");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onToken?.(value);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // 浏览器 / 短信面板由它们自己接管界面。
  if (webLogin) {
    return (
      <WebLoginPanel
        providerId={webLogin.providerId}
        label={webLogin.label}
        onClose={() => {
          setWebLogin(null);
          onClose?.();
        }}
        onComplete={onComplete}
      />
    );
  }
  if (smsLogin) {
    return (
      <SmsLoginPanel
        onClose={() => {
          setSmsLogin(false);
          onClose?.();
        }}
        onComplete={onComplete}
      />
    );
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <h3>接入 {label}</h3>
        <button className="secondary small" onClick={() => onClose?.()}>
          关闭
        </button>
      </div>
      {started?.mode === "oauth" && started.authUrl ? (
        <p>
          <a href={started.authUrl} target="_blank" rel="noreferrer">
            点击打开授权页
          </a>
        </p>
      ) : null}
      {started?.mode === "token" ? (
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            void submitToken();
          }}
        >
          <input
            type="password"
            placeholder="粘贴 API Key"
            value={tokenInput}
            onChange={(event) => setTokenInput(event.target.value)}
          />
          <button type="submit" disabled={busy || !tokenInput.trim()}>
            {busy ? "提交中…" : "接入"}
          </button>
        </form>
      ) : null}
      {notice ? <p className="notice">{notice}</p> : null}
      {error ? <p className="error-text">{error}</p> : null}
      <button className="secondary small" disabled={busy} onClick={() => void start()}>
        {busy ? "处理中…" : "重新发起"}
      </button>
    </div>
  );
}
