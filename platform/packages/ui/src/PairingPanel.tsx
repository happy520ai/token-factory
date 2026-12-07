import { useCallback, useEffect, useRef, useState } from "react";
import { api, type PairingDevice, type PairingPoll, type PairingStart } from "./api.js";

/**
 * 手机扫码登录。
 *
 * 存在理由：桌面版/本机控制台没带管理员 Token 时，用手机扫码批准一次就能登录，
 * 不必翻 `data/admin-token.txt`。安全模型由服务端负责——
 *   - 只有服务器本机能生成二维码（loopback + 同源）；
 *   - 二维码是一个短期 challenge，不是身份；过期即失效；
 *   - 首次绑定必须在这台电脑上再确认一次，之后只认已绑定的手机；
 *   - 手机端页面不接触 Token、会话或任何账号材料。
 * 本组件只负责把这三步串起来，不承担鉴权判断。
 */

const POLL_MS = 2_000;

interface PairingFlowProps {
  /** 登录成功后回调（会话 Cookie 已由服务端写入）。 */
  onApproved?: () => void;
  /** 紧凑模式用于登录卡片内部。 */
  compact?: boolean;
}

export function PairingFlow({ onApproved, compact = false }: PairingFlowProps) {
  const [challenge, setChallenge] = useState<PairingStart | null>(null);
  const [poll, setPoll] = useState<PairingPoll | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"start" | "finish" | null>(null);
  const [remaining, setRemaining] = useState(0);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const clock = useRef<ReturnType<typeof setInterval> | null>(null);
  const approved = useRef(false);

  const stop = useCallback(() => {
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
    if (clock.current) {
      clearInterval(clock.current);
      clock.current = null;
    }
  }, []);

  useEffect(() => stop, [stop]);

  const reset = () => {
    stop();
    setChallenge(null);
    setPoll(null);
    setRemaining(0);
    approved.current = false;
  };

  const start = async () => {
    setBusy("start");
    setError(null);
    setNotice(null);
    reset();
    try {
      const started = await api.pairingStart();
      setChallenge(started);
      setPoll({ state: "waiting", first: started.first, name: null, expiresAt: started.expiresAt });
      clock.current = setInterval(() => {
        setRemaining(Math.max(0, Math.round((started.expiresAt - Date.now()) / 1000)));
      }, 1_000);
      timer.current = setInterval(() => void tick(started), POLL_MS);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  /** 轮询挑战状态；批准后自动完成（首次绑定除外，那一步必须由人再点一次）。 */
  const tick = async (started: PairingStart) => {
    if (approved.current) return;
    try {
      const status = await api.pairingPoll(started.id);
      setPoll(status);
      if (status.state !== "approved") return;
      if (status.first) {
        // 首次绑定：停在「确认这台手机」，等电脑端显式确认。
        stop();
        setNotice("手机已确认。请核对下方设备名称，确认是你本人的手机后再点「完成绑定」。");
        return;
      }
      approved.current = true;
      stop();
      await api.pairingFinish(started.id);
      setNotice(`已由「${status.name ?? "已绑定手机"}」批准登录。`);
      setChallenge(null);
      onApproved?.();
    } catch (e) {
      const message = (e as Error).message;
      // 410 表示二维码失效，继续轮询没有意义。
      stop();
      setError(message);
      setChallenge(null);
    }
  };

  const confirmFirst = async () => {
    if (!challenge) return;
    setBusy("finish");
    setError(null);
    try {
      await api.pairingFinish(challenge.id, true);
      approved.current = true;
      setNotice("绑定完成，已进入控制台。");
      setChallenge(null);
      onApproved?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const needsConfirm = Boolean(challenge && challenge.first && poll?.state === "approved");

  return (
    <div className="stack">
      {!compact ? (
        <p className="muted small">
          用手机扫码批准一次即可登录，无需查找管理员 Token。二维码只在这台电脑上生成，3 分钟内有效。
        </p>
      ) : null}

      {!challenge ? (
        <div className="row">
          <button type="button" className="secondary" disabled={busy === "start"} onClick={() => void start()}>
            {busy === "start" ? "生成中…" : "用手机扫码登录"}
          </button>
        </div>
      ) : null}

      {error ? <p className="error-text">{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      {challenge ? (
        <>
          <div className="pairing-options">
            {challenge.options.map((option) => (
              <div className="pairing-option" key={option.address}>
                <img className="pairing-qr" src={option.image} alt={`配对二维码 ${option.address}`} />
                <span className="muted small mono">{option.address}</span>
              </div>
            ))}
          </div>
          <p className="muted small">
            手机连同一个 Wi-Fi 后扫码。剩余 {remaining}s · 状态：
            {poll?.state === "waiting"
              ? "等待扫码"
              : poll?.state === "scanned"
                ? "已扫码，请在手机上确认"
                : poll?.state === "approved"
                  ? "手机已确认"
                  : "—"}
            {challenge.first ? " · 首次绑定" : ""}
          </p>
          <div className="row">
            {needsConfirm ? (
              <button type="button" disabled={busy === "finish"} onClick={() => void confirmFirst()}>
                {busy === "finish" ? "完成中…" : "完成绑定"}
              </button>
            ) : null}
            <button type="button" className="secondary" onClick={reset}>
              取消
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** 设置页卡片：扫码登录 + 已绑定手机管理。 */
export default function PairingPanel() {
  const [devices, setDevices] = useState<PairingDevice[] | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.pairingDevices();
      setDevices(data.devices);
      setEnabled(data.enabled);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (device: PairingDevice) => {
    setError(null);
    setNotice(null);
    try {
      await api.pairingRevokeDevice(device.id);
      setNotice(`已撤销「${device.name}」，该手机不能再批准登录。`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="panel">
      <div className="panel-head">
        <h3>手机扫码登录</h3>
        <span className="muted small">
          {enabled ? "可用" : "未启用（服务端未设置 PLATFORM_PAIRING=1）"}
        </span>
      </div>
      <PairingFlow onApproved={() => void load()} />

      <div className="pairing-devices">
        <h4>已绑定手机（{devices?.length ?? 0}）</h4>
        {error ? <p className="error-text">{error}</p> : null}
        {notice ? <p className="notice">{notice}</p> : null}
        {devices === null ? (
          <p className="muted small">读取中…</p>
        ) : devices.length === 0 ? (
          <p className="muted small">还没有绑定任何手机。第一次扫码会走「首次绑定」流程。</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>设备</th>
                  <th>绑定时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {devices.map((device) => (
                  <tr key={device.id}>
                    <td>{device.name}</td>
                    <td className="small muted">{new Date(device.createdAt).toLocaleString()}</td>
                    <td>
                      <button className="link small" onClick={() => void revoke(device)}>
                        撤销
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
