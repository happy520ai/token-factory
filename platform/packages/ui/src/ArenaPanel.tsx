import { useEffect, useRef, useState } from "react";
import { arenaBrowserRelayStatus, arenaCapabilities, arenaEvaluate } from "./api.js";
import {
  arenaEventType,
  buildArenaRequestBody,
  ConsentGate,
  describeArenaEvent,
  isToolEvent,
  normalizeArenaResult,
  parseBrowserRelayStatus,
  summarizeCapabilities,
  validateArenaDraft,
  type ArenaBrowserRelayState,
  type ArenaDraft,
  type ArenaResultView,
  type ArenaTransport,
} from "./arena-support.js";

/**
 * Arena 独立操作面板。
 *
 * 安全约定（务必保持）：
 * - 进入页面不触发任何请求；能力探测和双路评估都必须由用户点按钮发起。
 * - 平台 Token / Cookie / cx / 验证码仅存于组件内存，绝不写 localStorage /
 *   sessionStorage / 日志；不预填任何真实秘密。
 * - 提交会真实产生副作用（webdev 会自动 deploy_project），每次都必须手动勾选
 *   「本次允许副作用」；勾选被消费一次即失效，不能复用、不自动重试、不轮询、不探活。
 * - 四个 UUID 必须由用户提供当前已有会话/消息的真实 ID；本面板不创建会话、不
 *   捏造端点，只提供「生成消息 ID」按钮（crypto.randomUUID，随机数而非会话）。
 * - 上游正文用 React 文本节点渲染（自动转义），绝不用 dangerouslySetInnerHTML；
 *   工具事件只展示类型/内容，绝不执行。a/b 不显示真实模型名，也不宣称已在线验证。
 */

const EMPTY: ArenaDraft = {
  platformToken: "",
  conversationId: "",
  userMessageId: "",
  modelAMessageId: "",
  modelBMessageId: "",
  userContent: "",
  cookie: "",
  cx: "",
  recaptchaV3Token: "",
};

type FieldKey = keyof ArenaDraft;

export default function ArenaPanel() {
  const [draft, setDraft] = useState<ArenaDraft>({ ...EMPTY });
  const [transport, setTransport] = useState<ArenaTransport>("browser");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<"capabilities" | "evaluate" | null>(null);
  const [checkingRelay, setCheckingRelay] = useState(false);
  const [relayStatus, setRelayStatus] = useState<ArenaBrowserRelayState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<string | null>(null);
  const [result, setResult] = useState<ArenaResultView | null>(null);
  const consentGateRef = useRef(new ConsentGate());
  const controllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      controllerRef.current?.abort();
    };
  }, []);

  const set = (key: FieldKey) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    setDraft((current) => ({ ...current, [key]: event.target.value }));
  };

  const toggleConsent = (event: React.ChangeEvent<HTMLInputElement>) => {
    setConsent(event.target.checked);
    consentGateRef.current.grant(event.target.checked);
  };

  /** 评估结束后清空敏感材料；保留提示词与四个 ID 便于复核。 */
  const clearSecrets = () => {
    setDraft((current) => ({ ...current, platformToken: "", cookie: "", cx: "", recaptchaV3Token: "" }));
    setConsent(false);
    consentGateRef.current.grant(false);
  };

  /**
   * 切换传输方式时清空站点会话材料并作废本次授权，避免把直连模式的凭据
   * 或旧授权带到浏览器中继；平台 Token 不落盘，保留输入框内容以便继续使用。
   */
  const changeTransport = (next: ArenaTransport) => {
    if (next === transport || busy !== null) return;
    setTransport(next);
    consentGateRef.current.grant(false);
    setConsent(false);
    setDraft((current) => ({ ...current, cookie: "", cx: "", recaptchaV3Token: "" }));
    setError(null);
    setNotice(null);
    setCapabilities(null);
    setResult(null);
    setRelayStatus(null);
  };

  /** 仅手动触发；不轮询、不在挂载时请求，状态只保留在当前页面内存。 */
  const checkRelay = () => {
    const token = draft.platformToken.trim();
    if (!token || busy !== null || checkingRelay) return;
    const controller = new AbortController();
    setCheckingRelay(true);
    setError(null);
    setRelayStatus(null);
    arenaBrowserRelayStatus(token, controller.signal)
      .then((raw) => {
        if (!mountedRef.current) return;
        setRelayStatus(parseBrowserRelayStatus(raw));
      })
      .catch((e: Error) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setRelayStatus(null);
        setError(arenaSafeErrorFromThrown(e));
      })
      .finally(() => {
        if (mountedRef.current) setCheckingRelay(false);
      });
  };

  const loadCapabilities = () => {
    if (!draft.platformToken.trim() || busy) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setBusy("capabilities");
    setError(null);
    setNotice(null);
    arenaCapabilities(draft.platformToken.trim(), controller.signal)
      .then((raw) => {
        if (!mountedRef.current) return;
        setCapabilities(summarizeCapabilities(raw));
        setNotice("能力信息已载入（仅展示服务端返回内容，不代表该能力已在线验证）。");
      })
      .catch((e: Error) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setError(arenaSafeErrorFromThrown(e));
      })
      .finally(() => {
        controllerRef.current = null;
        if (mountedRef.current) setBusy(null);
      });
  };

  const submit = () => {
    if (busy) return;
    const mode = transport;
    const problems = validateArenaDraft(draft, consentGateRef.current.isGranted, mode);
    if (problems.length > 0) {
      setError(problems.join("；"));
      setNotice(null);
      return;
    }

    // 提交前消费勾选：本次授权立即失效，不能重复提交复用。
    if (!consentGateRef.current.consume()) {
      setError("副作用授权已消费，请重新勾选后才能再次提交。");
      return;
    }
    setConsent(false);
    setError(null);
    setNotice(null);
    setResult(null);
    setCapabilities(null);

    const token = draft.platformToken.trim();
    const body = buildArenaRequestBody(draft, mode);
    const controller = new AbortController();
    controllerRef.current = controller;
    setBusy("evaluate");

    // 该 POST 会一直挂起直到人工在网页侧完成，绝不能被当成队列回执。
    if (mode === "browser") {
      setNotice("浏览器中继请求已发出，正在等待浏览器接管。请在本次请求返回前打开配套弹窗并手动接收任务，在页面中确认后使用页面原生 Send 发送；本页不自动轮询，也不会读取站点会话材料。");
    }

    arenaEvaluate(body, token, controller.signal)
      .then((raw) => {
        if (!mountedRef.current) return;
        // 两种传输最终都返回完整 ArenaEvaluationResult，浏览器结果同样展示。
        setResult(normalizeArenaResult(raw));
        setNotice("评估已返回；通道标注 A / B，不代表真实模型身份。");
      })
      .catch((e: Error) => {
        if (!mountedRef.current) return;
        if (controller.signal.aborted) {
          setNotice(
            mode === "browser"
              ? "已取消等待。浏览器中继请求可能已被页面接管或已发送；取消无法撤销上游已发生的操作。"
              : "已取消本次评估；取消无法撤销上游已发生的操作。",
          );
          return;
        }
        setNotice(null);
        setError(arenaSafeErrorFromThrown(e));
      })
      .finally(() => {
        controllerRef.current = null;
        // 无论成功/失败/取消，都清除 Token / Cookie / cx / 验证码。
        clearSecrets();
        if (mountedRef.current) setBusy(null);
      });
  };

  const cancel = () => {
    controllerRef.current?.abort();
  };

  const generateMessageId = () => {
    const id = crypto.randomUUID();
    setDraft((current) => ({ ...current, userMessageId: id }));
  };

  return (
    <div className="panel arena-panel">
      <div className="panel-head">
        <div>
          <h3>Arena 独立操作面板</h3>
          <p className="muted small">
            双路对比实验入口。进入本页不会发起任何请求；所有调用均需手动点击。浏览器中继模式不在本页接触站点凭据，
            直连模式的会话材料只存在于当前页面内存。
          </p>
        </div>
        <span className="badge stopped">未验证 · 身份未知</span>
      </div>

      <div className="arena-warning">
        <strong>危险操作提示</strong>
        <p className="small">
          上游 webdev 会自动执行 <code>deploy_project</code>。本面板不会自动部署：每次提交都必须手动勾选
          「本次允许副作用」。勾选只生效一次，提交前即消费；本面板不自动重试、不后台轮询、不探活。取消只会中止等待与连接，无法撤销上游已发生的部署副作用。
          浏览器中继也不能消除该副作用：在页面中确认并点击原生 Send 后，上游仍可能执行部署。
          通道 A / B 仅为占位标注，不表示真实模型身份，也不代表本能力已在线验证。
        </p>
      </div>

      {error ? <p className="error-text">错误：{error}</p> : null}
      {notice ? <p className="notice">{notice}</p> : null}

      <div className="arena-grid">
        <section className="arena-card">
          <h4>1. 认证与传输</h4>
          <p className="muted small">平台 Token 是网关凭据（Bearer / x-api-key），不是管理员登录 Cookie；两种传输方式都需要，请手动填入，不做任何预填。</p>
          <label className="field">
            <span>平台 Token（网关 Key）</span>
            <input type="password" value={draft.platformToken} onChange={set("platformToken")} autoComplete="off" placeholder="手动填入" disabled={busy !== null} />
          </label>
          <label className="field">
            <span>传输方式</span>
            <select
              value={transport}
              onChange={(event) => changeTransport(event.target.value as ArenaTransport)}
              disabled={busy !== null || checkingRelay}
            >
              <option value="browser">浏览器中继（推荐：不在本页输入站点凭据）</option>
              <option value="direct">直连上游（手动 Cookie / cx / 验证码）</option>
            </select>
          </label>
          {transport === "browser" ? (
            <>
              <p className="muted small">
                浏览器中继需在本机常规 Chromium / Edge 中安装配套扩展，源码位于 <code>platform/tools/arena-browser-relay</code>；
                不假定应用内支持扩展。扩展与真实上游的联调未在线验证，本页不宣称已连接。
              </p>
              <p className="muted small">
                本页不接收、不保存、不转发站点 Cookie / cx / reCAPTCHA，也无需填写会话或消息 ID。提交后任务进入中继队列，
                需在配套弹窗中手动接收任务并在页面确认，再使用页面原生 Send 发送。
              </p>
              <div className="row">
                <button
                  type="button"
                  className="secondary small"
                  disabled={busy !== null || checkingRelay || !draft.platformToken.trim()}
                  onClick={checkRelay}
                >
                  {checkingRelay ? "检查中…" : "检查浏览器中继连接"}
                </button>
                <span className="muted small">{relayStatus ? relayStatusText(relayStatus) : "仅手动检查，不自动轮询。"}</span>
              </div>
            </>
          ) : (
            <p className="muted small">直连模式保留原有手动会话材料流程；Cookie / cx / 验证码只存在于当前页面内存。</p>
          )}
          <button type="button" className="secondary small" disabled={busy !== null || !draft.platformToken.trim()} onClick={loadCapabilities}>
            {busy === "capabilities" ? "载入中…" : "手动载入能力信息"}
          </button>
          <p className="muted small">需要平台 Token；响应字段不强依赖，原样展示服务端返回内容。</p>
          {capabilities ? <pre className="logs arena-capabilities">{capabilities}</pre> : null}
        </section>

        {transport === "direct" ? (
        <section className="arena-card">
          <h4>2. 已有会话与消息 ID</h4>
          <p className="muted small">四个 ID 必须互不相同，且来自当前已有会话/消息的真实 UUID。本面板不创建会话、不提供新会话协议。</p>
          <label className="field">
            <span>会话 ID（conversation，用户自行提供已有会话）</span>
            <input value={draft.conversationId} onChange={set("conversationId")} placeholder="existing-conversation-uuid" disabled={busy !== null} />
          </label>
          <label className="field">
            <span>用户消息 ID</span>
            <div className="row">
              <input value={draft.userMessageId} onChange={set("userMessageId")} placeholder="existing-user-message-uuid" disabled={busy !== null} />
              <button type="button" className="secondary small" onClick={generateMessageId} disabled={busy !== null} title="仅生成随机消息 ID，不创建会话">
                生成消息 ID
              </button>
            </div>
          </label>
          <label className="field">
            <span>A 通道消息 ID</span>
            <input value={draft.modelAMessageId} onChange={set("modelAMessageId")} placeholder="existing-message-uuid" disabled={busy !== null} />
          </label>
          <label className="field">
            <span>B 通道消息 ID</span>
            <input value={draft.modelBMessageId} onChange={set("modelBMessageId")} placeholder="another-existing-message-uuid" disabled={busy !== null} />
          </label>
        </section>
        ) : null}

        <section className="arena-card">
          <h4>{transport === "browser" ? "2. 提示词" : "3. 提示词与站点材料"}</h4>
          <label className="field">
            <span>用户提示词（userMessage.content）</span>
            <textarea rows={3} value={draft.userContent} onChange={set("userContent")} placeholder="本次要送入双路评估的用户消息" disabled={busy !== null} />
          </label>
          {transport === "direct" ? (
            <>
              <label className="field">
                <span>站点 Cookie（敏感，仅内存）</span>
                <textarea rows={2} value={draft.cookie} onChange={set("cookie")} autoComplete="off" placeholder="手动填入" disabled={busy !== null} />
              </label>
              <label className="field">
                <span>cx：JSON 对象或 opaque 字符串（敏感，仅内存）</span>
                <textarea rows={2} value={draft.cx} onChange={set("cx")} autoComplete="off" placeholder='例如 {"k":"v"} 或原样字符串' disabled={busy !== null} />
              </label>
              <label className="field">
                <span>reCAPTCHA v3 Token（敏感，仅内存）</span>
                <input type="password" value={draft.recaptchaV3Token} onChange={set("recaptchaV3Token")} autoComplete="off" placeholder="手动填入" disabled={busy !== null} />
              </label>
            </>
          ) : null}
        </section>
      </div>

      <div className="arena-submit">
        <label className="checkline">
          <input type="checkbox" checked={consent} onChange={toggleConsent} disabled={busy !== null} />
          本次允许副作用（will call webdev / deploy_project）
        </label>
        <div className="row">
          <button type="button" disabled={busy !== null || !consent} onClick={submit}>
            {busy === "evaluate" ? "提交中…" : transport === "browser" ? "提交到浏览器中继" : "提交评估"}
          </button>
          <button type="button" className="secondary" disabled={busy === null} onClick={cancel}>
            取消请求
          </button>
          <span className="muted small">
            {transport === "browser"
              ? "浏览器中继 · 非流式 · 需在配套弹窗手动接收"
              : "非流式 · 不使用管理 Cookie · 取消后立即中止"}
          </span>
        </div>
      </div>

      {result ? (
        <div className="arena-result">
          <h4>返回结果</h4>
          <p className="muted small">返回 ID：<code>{result.id || "—"}</code> · 事件 {result.events.length} 条（仅展示，不执行）</p>
          <div className="arena-channels">
            <ChannelView label="通道 A（非真实模型名）" channel={result.a} />
            <ChannelView label="通道 B（非真实模型名）" channel={result.b} />
          </div>
          {result.events.length > 0 ? (
            <div className="arena-events">
              <h5>工具 / 类型事件（不执行）</h5>
              {result.events.map((event, index) => (
                <div key={index} className="arena-event">
                  <span className="badge stopped">{arenaEventType(event)}</span>
                  {isToolEvent(event) ? <span className="badge media">仅展示，不执行</span> : null}
                  <pre className="logs">{describeArenaEvent(event)}</pre>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ChannelView({ label, channel }: { label: string; channel: ArenaResultView["a"] }) {
  return (
    <div className="arena-channel">
      <div className="panel-head">
        <strong>{label}</strong>
        <span className="badge">{channel.finishReason}</span>
      </div>
      <pre className="arena-text">{channel.text || "(空)"}</pre>
      {channel.metadata !== null ? (
        <details>
          <summary className="muted small">元数据（原样展示）</summary>
          <pre className="logs">{JSON.stringify(channel.metadata, null, 2)}</pre>
        </details>
      ) : null}
    </div>
  );
}

/** 翻译 broker 布尔契约推导出的状态；confirmed 不等于网页已经发送。 */
function relayStatusText(status: ArenaBrowserRelayState): string {
  if (status === "disconnected") return "状态：未连接（broker 返回 connected=false）";
  if (status === "idle") return "状态：已连接，空闲（broker 返回 connected=true）";
  if (status === "waiting") return "状态：等待浏览器接管（broker 返回 pending=true）";
  if (status === "confirmed") return "状态：已确认，等待网页结果（不等于网页已经发送）";
  return "状态：未知（未返回可识别的布尔状态，不视为已连接）";
}

/** 只把 Error.message 当作服务端已给出的安全文本；不拼接请求内容。 */
function arenaSafeErrorFromThrown(error: unknown): string {
  if (error instanceof Error) return error.message || "请求失败";
  return "请求失败";
}
