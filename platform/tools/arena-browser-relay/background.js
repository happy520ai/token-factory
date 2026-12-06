"use strict";

/**
 * Arena browser relay service worker.
 *
 * The platform key is accepted once from the popup and used for a single
 * connection request; it is never persisted. The scoped relay credential and
 * the minimal active-job binding are kept only in chrome.storage.session.
 * Prompts, IDs and raw frames are never written to local or sync storage. The
 * relay credential is never sent to the page or the isolated content script.
 * A claimed job's prompt and ID are delivered to that isolated UI after the
 * explicit popup claim; after the user confirms, the prompt is also given to
 * the MAIN-world matcher for exact request-body comparison.
 */

const GATEWAY_ORIGIN = "http://127.0.0.1:8480";
const GATEWAY_BASE = `${GATEWAY_ORIGIN}/gw/arena/browser`;
const STATE_KEY = "relayState";
const SESSION_ACCESS_LEVEL = "TRUSTED_CONTEXTS";
const MAX_PLATFORM_KEY_LENGTH = 4096;
const MAX_RELAY_TOKEN_LENGTH = 512;
const MAX_PROMPT_CHARS = 100000;
const MAX_FRAMES_BYTES = 512 * 1024;
const GATEWAY_TIMEOUT_MS = 15000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const FAILURE_CODES = new Set([
  "verification_required",
  "upstream_error",
  "invalid_stream",
  "disconnected",
]);
const ACTIONS = new Set(["connect", "claim", "confirm", "complete", "fail", "disconnect"]);

class RelayError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RelayError";
    this.code = code;
  }
}

function relayError(code, message) {
  return new RelayError(code, message);
}

function serializeError(error) {
  if (error instanceof RelayError) {
    return { code: error.code, message: error.message };
  }
  return { code: "browser_relay_failed", message: "中继操作失败" };
}

function safeText(value, fallback) {
  if (typeof value !== "string") return fallback;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text ? text.slice(0, 200) : fallback;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isArenaUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.origin === "https://arena.ai"
      && url.protocol === "https:"
      && url.hostname === "arena.ai"
      && url.port === ""
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

function sanitizeState(value) {
  if (!isRecord(value)) return null;
  if (typeof value.token !== "string"
    || !value.token
    || value.token.length > MAX_RELAY_TOKEN_LENGTH) return null;
  if (!Number.isFinite(value.expiresAt)) return null;

  let job = null;
  if (value.job !== undefined && value.job !== null) {
    const candidate = value.job;
    if (!isRecord(candidate)
      || typeof candidate.id !== "string"
      || !UUID_RE.test(candidate.id)
      || typeof candidate.prompt !== "string"
      || !candidate.prompt
      || candidate.prompt.length > MAX_PROMPT_CHARS
      || !Number.isFinite(candidate.deadline)
      || !Number.isSafeInteger(candidate.tabId)
      || candidate.tabId < 1
      || typeof candidate.confirmed !== "boolean") {
      return null;
    }
    job = {
      id: candidate.id,
      prompt: candidate.prompt,
      deadline: candidate.deadline,
      tabId: candidate.tabId,
      confirmed: candidate.confirmed,
    };
  }
  return { token: value.token, expiresAt: value.expiresAt, job };
}

function statusOf(state) {
  if (!state) return { connected: false, expiresAt: null, job: null };
  return {
    connected: true,
    expiresAt: state.expiresAt,
    job: state.job
      ? { deadline: state.job.deadline, confirmed: state.job.confirmed }
      : null,
  };
}

async function configureSessionStorage() {
  try {
    if (chrome.storage && chrome.storage.session
      && typeof chrome.storage.session.setAccessLevel === "function") {
      await chrome.storage.session.setAccessLevel({
        accessLevel: SESSION_ACCESS_LEVEL,
      });
    }
  } catch {
    // Older Chromium builds use the trusted-context default already.
  }
}

void configureSessionStorage();

let cachedState;
let stateQueue = Promise.resolve();

async function loadState() {
  if (cachedState !== undefined) return cachedState;
  try {
    const stored = await chrome.storage.session.get(STATE_KEY);
    cachedState = sanitizeState(stored ? stored[STATE_KEY] : null);
  } catch {
    cachedState = null;
  }
  return cachedState;
}

async function persistState() {
  if (cachedState) {
    await chrome.storage.session.set({ [STATE_KEY]: cachedState });
  } else {
    await chrome.storage.session.remove(STATE_KEY);
  }
}

function withState(operation) {
  const run = stateQueue.then(async () => {
    await loadState();
    return operation();
  });
  stateQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function cancelTab(tabId) {
  if (!Number.isSafeInteger(tabId) || tabId < 1) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: "relay:cancel" });
  } catch {
    // The tab may have been closed or navigated away. Nothing to retry.
  }
}

async function clearState(notifyTab) {
  const previous = cachedState;
  cachedState = null;
  try {
    await persistState();
  } catch {
    // Keep the in-memory decision: an unpersisted stale token is safer unset.
  }
  if (notifyTab && previous && previous.job) {
    await cancelTab(previous.job.tabId);
  }
}

async function liveState() {
  const state = await loadState();
  if (!state) return null;
  if (!(state.expiresAt > Date.now())) {
    await clearState(true);
    return null;
  }
  return state;
}

async function gatewayRequest(action, credential, body, timeoutMs) {
  if (!ACTIONS.has(action)) {
    throw relayError("invalid_action", "不支持的中继操作");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || GATEWAY_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${GATEWAY_BASE}/${action}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body || {}),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    throw relayError("gateway_unreachable", "无法连接本机中继网关");
  } finally {
    clearTimeout(timer);
  }

  let text = "";
  try {
    text = await response.text();
  } catch {
    throw relayError("gateway_error", "中继网关响应不可读");
  }
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
    const code = error && typeof error.code === "string" && SAFE_CODE_RE.test(error.code)
      ? error.code
      : "gateway_error";
    const message = error
      ? safeText(error.message, `中继网关返回 HTTP ${response.status}`)
      : `中继网关返回 HTTP ${response.status}`;
    throw new RelayError(code, message);
  }
  if (!isRecord(payload)) {
    throw relayError("gateway_error", "中继网关响应格式无效");
  }
  return payload;
}

function assertPopupSender(sender) {
  const prefix = `chrome-extension://${chrome.runtime.id}/`;
  const origin = `chrome-extension://${chrome.runtime.id}`;
  const urlMatches = Boolean(sender) && typeof sender.url === "string" && sender.url.startsWith(prefix);
  const originMatches = Boolean(sender) && typeof sender.origin === "string" && sender.origin === origin;
  if (!sender
    || sender.id !== chrome.runtime.id
    || sender.tab
    || (!urlMatches && !originMatches)) {
    throw relayError("unauthorized_sender", "消息来源无效");
  }
}

function assertContentSender(sender, expectedTabId) {
  if (!sender
    || sender.id !== chrome.runtime.id
    || !sender.tab
    || sender.tab.id !== expectedTabId
    || sender.frameId !== 0
    || !isArenaUrl(sender.url)) {
    throw relayError("unauthorized_sender", "消息来源无效");
  }
}

function assertContentOrigin(sender) {
  if (!sender
    || sender.id !== chrome.runtime.id
    || !sender.tab
    || sender.frameId !== 0
    || !isArenaUrl(sender.url)) {
    throw relayError("unauthorized_sender", "消息来源无效");
  }
}

function validateClaimedJob(value) {
  if (!isRecord(value)
    || typeof value.id !== "string"
    || !UUID_RE.test(value.id)
    || typeof value.prompt !== "string"
    || !value.prompt.trim()
    || value.prompt.length > MAX_PROMPT_CHARS
    || !Number.isFinite(value.deadline)
    || value.deadline <= Date.now()) {
    throw relayError("invalid_job", "中继任务格式无效");
  }
  return {
    id: value.id,
    prompt: value.prompt,
    deadline: value.deadline,
  };
}

async function handleConnect(message, sender) {
  assertPopupSender(sender);
  const rawKey = message.platformKey;
  if (typeof rawKey !== "string") {
    throw relayError("invalid_key", "请输入平台 Key");
  }
  const platformKey = rawKey.trim();
  if (!platformKey || platformKey.length > MAX_PLATFORM_KEY_LENGTH || /[\r\n\u0000]/.test(platformKey)) {
    throw relayError("invalid_key", "平台 Key 格式无效");
  }

  return withState(async () => {
    const existing = await liveState();
    if (existing) {
      throw relayError("already_connected", "已有活动中的中继，请先断开连接");
    }
    const result = await gatewayRequest("connect", platformKey, {}, 20000);
    if (typeof result.token !== "string"
      || !result.token
      || result.token.length > MAX_RELAY_TOKEN_LENGTH
      || !Number.isFinite(result.expiresAt)
      || result.expiresAt <= Date.now()) {
      throw relayError("gateway_error", "中继网关返回的凭据无效");
    }
    cachedState = {
      token: result.token,
      expiresAt: result.expiresAt,
      job: null,
    };
    await persistState();
    return { ok: true, status: statusOf(cachedState) };
  });
}

async function handleClaim(message, sender) {
  assertPopupSender(sender);
  const tabId = message.tabId;
  if (!Number.isSafeInteger(tabId) || tabId < 1) {
    throw relayError("invalid_tab", "请选择一个已打开的 Arena 标签页");
  }

  return withState(async () => {
    const state = await liveState();
    if (!state) throw relayError("not_connected", "尚未连接中继");
    if (state.job) throw relayError("job_pending", "当前任务尚未结束，请先完成或断开连接");

    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw relayError("invalid_tab", "所选标签页已不存在");
    }
    if (!tab || !isArenaUrl(tab.url)) {
      throw relayError("invalid_tab", "所选标签页不是已打开的 https://arena.ai 页面");
    }

    let ready = null;
    try {
      ready = await chrome.tabs.sendMessage(tabId, { type: "relay:ping" });
    } catch {
      ready = null;
    }
    if (!ready || ready.ok !== true) {
      throw relayError("tab_not_ready", "所选 Arena 页面尚未加载中继脚本，请刷新页面后重试");
    }

    const response = await gatewayRequest("claim", state.token, {}, 25000);
    if (!isRecord(response) || !Object.prototype.hasOwnProperty.call(response, "job")) {
      throw relayError("invalid_job", "中继网关返回的任务格式无效");
    }
    if (response.job === null) {
      return { ok: true, job: null, status: statusOf(state) };
    }

    const claimed = validateClaimedJob(response.job);
    const job = {
      id: claimed.id,
      prompt: claimed.prompt,
      deadline: claimed.deadline,
      tabId,
      confirmed: false,
    };
    state.job = job;
    await persistState();

    let delivered = null;
    try {
      delivered = await chrome.tabs.sendMessage(tabId, {
        type: "relay:job",
        jobId: job.id,
        prompt: job.prompt,
        deadline: job.deadline,
      });
    } catch {
      delivered = null;
    }
    if (!delivered || delivered.ok !== true) {
      try {
        await gatewayRequest("fail", state.token, {
          jobId: job.id,
          code: "disconnected",
        }, 10000);
      } catch {
        // No retry. The server deadline settles an unreachable job.
      }
      if (state.job && state.job.id === job.id) {
        state.job = null;
        await persistState();
      }
      throw relayError("tab_unavailable", "任务无法送达 Arena 页面，已终止本次等待");
    }

    return {
      ok: true,
      job: { deadline: job.deadline },
      status: statusOf(state),
    };
  });
}

async function handleConfirm(message, sender) {
  return withState(async () => {
    const state = await liveState();
    if (!state) throw relayError("not_connected", "尚未连接中继");
    const job = state.job;
    if (!job) throw relayError("no_job", "当前没有待确认任务");
    assertContentSender(sender, job.tabId);
    if (typeof message.jobId !== "string" || message.jobId !== job.id) {
      throw relayError("job_conflict", "任务编号不匹配");
    }
    if (job.confirmed) {
      throw relayError("already_confirmed", "本次任务已确认");
    }
    if (Date.now() >= job.deadline) {
      throw relayError("job_expired", "任务已超时");
    }

    await gatewayRequest("confirm", state.token, { jobId: job.id }, 15000);
    job.confirmed = true;
    await persistState();

    return {
      ok: true,
      job: {
        jobId: job.id,
        prompt: job.prompt,
        deadline: job.deadline,
        confirmed: true,
      },
    };
  });
}

async function handleComplete(message, sender) {
  return withState(async () => {
    const state = await liveState();
    if (!state) throw relayError("not_connected", "尚未连接中继");
    const job = state.job;
    if (!job) throw relayError("no_job", "当前没有进行中的任务");
    assertContentSender(sender, job.tabId);
    if (typeof message.jobId !== "string" || message.jobId !== job.id) {
      throw relayError("job_conflict", "任务编号不匹配");
    }
    if (!job.confirmed) throw relayError("not_confirmed", "任务尚未经过网页内确认");
    if (Date.now() >= job.deadline) throw relayError("job_expired", "任务已超时");

    if (typeof message.id !== "string" || !UUID_RE.test(message.id)) {
      throw relayError("invalid_result", "上游会话编号无效");
    }
    if (typeof message.frames !== "string" || !message.frames) {
      throw relayError("invalid_result", "缺少上游响应帧");
    }
    let byteLength;
    try {
      byteLength = new TextEncoder().encode(message.frames).byteLength;
    } catch {
      throw relayError("invalid_result", "上游响应帧无效");
    }
    if (byteLength > MAX_FRAMES_BYTES) {
      throw relayError("payload_too_large", "上游响应帧超过 512 KiB 上限");
    }

    await gatewayRequest("complete", state.token, {
      jobId: job.id,
      id: message.id,
      frames: message.frames,
    }, 20000);
    state.job = null;
    await persistState();
    return { ok: true };
  });
}

async function handleFail(message, sender) {
  return withState(async () => {
    const state = await liveState();
    if (!state) throw relayError("not_connected", "尚未连接中继");
    const job = state.job;
    if (!job) throw relayError("no_job", "当前没有进行中的任务");
    assertContentSender(sender, job.tabId);
    if (typeof message.jobId !== "string" || message.jobId !== job.id) {
      throw relayError("job_conflict", "任务编号不匹配");
    }
    if (!job.confirmed) throw relayError("not_confirmed", "任务尚未经过网页内确认");
    if (typeof message.code !== "string" || !FAILURE_CODES.has(message.code)) {
      throw relayError("invalid_result", "失败代码无效");
    }

    await gatewayRequest("fail", state.token, {
      jobId: job.id,
      code: message.code,
    }, 12000);
    state.job = null;
    await persistState();
    return { ok: true };
  });
}

async function handleHello(message, sender) {
  assertContentOrigin(sender);
  return withState(async () => {
    const state = await liveState();
    if (!state || !state.job || sender.tab.id !== state.job.tabId) {
      return { ok: true, job: null };
    }
    return {
      ok: true,
      job: {
        jobId: state.job.id,
        prompt: state.job.prompt,
        deadline: state.job.deadline,
        confirmed: state.job.confirmed,
        expired: Date.now() >= state.job.deadline,
      },
    };
  });
}

async function handleState(message, sender) {
  assertPopupSender(sender);
  return withState(async () => {
    const state = await liveState();
    return { ok: true, status: statusOf(state) };
  });
}

async function handleDisconnect(message, sender) {
  assertPopupSender(sender);
  return withState(async () => {
    const state = await loadState();
    let warning = null;
    if (state && state.expiresAt > Date.now()) {
      try {
        await gatewayRequest("disconnect", state.token, {}, 10000);
      } catch (error) {
        warning = error instanceof RelayError ? error.code : "browser_relay_failed";
      }
    }
    const tabId = state && state.job ? state.job.tabId : null;
    cachedState = null;
    try {
      await persistState();
    } catch {
      // The popup still sees a local disconnect; the token cannot be reused here.
    }
    if (tabId) await cancelTab(tabId);
    return { ok: true, warning };
  });
}

const MESSAGE_HANDLERS = {
  "relay:connect": handleConnect,
  "relay:claim": handleClaim,
  "relay:confirm": handleConfirm,
  "relay:complete": handleComplete,
  "relay:fail": handleFail,
  "relay:hello": handleHello,
  "relay:state": handleState,
  "relay:disconnect": handleDisconnect,
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isRecord(message) || typeof message.type !== "string") {
    sendResponse({
      ok: false,
      error: { code: "invalid_message", message: "消息格式无效" },
    });
    return false;
  }
  const handler = MESSAGE_HANDLERS[message.type];
  if (!handler) {
    sendResponse({
      ok: false,
      error: { code: "unsupported_message", message: "不支持的消息" },
    });
    return false;
  }
  Promise.resolve()
    .then(() => handler(message, sender))
    .then(
      (result) => sendResponse(result),
      (error) => sendResponse({ ok: false, error: serializeError(error) }),
    );
  return true;
});
