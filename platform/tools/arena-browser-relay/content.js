"use strict";

/**
 * Isolated-world companion for the Arena browser relay.
 *
 * This script never receives a gateway credential. It renders one explicit
 * per-job confirmation UI, asks the service worker to confirm after a genuine
 * trusted click, and only then arms the MAIN-world passive fetch observer.
 */

(() => {
  const ORIGIN = "https://arena.ai";
  if (window.location.origin !== ORIGIN) return;
  const CONTENT_FLAG = "__arenaBrowserRelayContentLoaded";
  if (window[CONTENT_FLAG]) return;
  window[CONTENT_FLAG] = true;

  const PAGE_TYPES = Object.freeze({
    ARM: "arena-browser-relay/arm",
    DISARM: "arena-browser-relay/disarm",
    PING: "arena-browser-relay/ping",
    READY: "arena-browser-relay/ready",
    ARMED: "arena-browser-relay/armed",
    CAPTURE: "arena-browser-relay/capture",
    ERROR: "arena-browser-relay/error",
  });
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const MAX_PROMPT_CHARS = 100000;
  const MAX_FRAMES_BYTES = 512 * 1024;
  const SAFE_ERROR_CODES = new Set([
    "verification_required",
    "upstream_error",
    "invalid_stream",
    "disconnected",
  ]);

  let job = null;
  let host = null;
  let ui = null;
  let ticker = null;

  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function safeMessage(error) {
    const raw = error && typeof error.message === "string" ? error.message : "操作失败";
    return raw.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 180);
  }

  function sendToPage(type, payload) {
    try {
      window.postMessage({ type, ...(payload || {}) }, ORIGIN);
    } catch {
      // The page may be tearing down. Nothing to retry.
    }
  }

  function disarmPage() {
    if (job) sendToPage(PAGE_TYPES.DISARM, { jobId: job.id });
    else sendToPage(PAGE_TYPES.DISARM, {});
  }

  function timeLabel(deadline) {
    try {
      return new Date(deadline).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return "";
    }
  }

  function setStatus(text) {
    if (ui && ui.status) ui.status.textContent = text;
  }

  function stopTicker() {
    if (ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  function refreshDeadline() {
    if (!job || !ui) return;
    const remaining = job.deadline - Date.now();
    const suffix = remaining > 0
      ? `剩余 ${Math.ceil(remaining / 1000)} 秒`
      : "已超时";
    ui.deadline.textContent = `任务截止 ${timeLabel(job.deadline)} · ${suffix}`;
    if (remaining <= 0) {
      if (!job.expired) {
        job.expired = true;
        updateControls();
        setStatus("任务已超时。请断开连接后重新开始；扩展不会自动重试。");
      }
      disarmPage();
      stopTicker();
    }
  }

  function startTicker() {
    stopTicker();
    ticker = setInterval(refreshDeadline, 1000);
    refreshDeadline();
  }

  function removeOverlay(clearJob) {
    stopTicker();
    if (host) host.remove();
    host = null;
    ui = null;
    if (clearJob) job = null;
  }

  function updateControls() {
    if (!ui || !job) return;
    const locked = Boolean(job.confirmed || job.busy || job.expired || job.forwarded
      || job.confirmFailed || job.settled);
    ui.checkbox.disabled = locked;
    ui.confirm.disabled = locked || !ui.checkbox.checked;
    ui.copy.disabled = Boolean(job.busy);
    ui.confirm.textContent = job.confirmed
      ? "已确认，等待手动发送"
      : "确认本次并填入提示词";
    ui.badge.textContent = job.confirmed
      ? "已确认"
      : (job.expired ? "已超时" : "待确认");
    ui.badge.dataset.state = job.confirmed ? "confirmed" : (job.expired ? "expired" : "waiting");
  }

  function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function buildOverlay() {
    if (!job) return;
    if (host) return;
    host = document.createElement("div");
    host.setAttribute("data-arena-browser-relay", "");
    host.style.position = "fixed";
    host.style.right = "16px";
    host.style.bottom = "16px";
    host.style.zIndex = "2147483647";
    host.style.width = "340px";
    host.style.maxWidth = "calc(100vw - 32px)";
    host.style.fontFamily = "system-ui, -apple-system, 'Segoe UI', sans-serif";
    host.style.fontSize = "12px";
    host.style.lineHeight = "1.45";
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .panel {
        box-sizing: border-box;
        width: 100%;
        max-height: 70vh;
        overflow: auto;
        padding: 12px;
        border: 1px solid #c9ced6;
        border-radius: 10px;
        background: #ffffff;
        color: #111827;
        box-shadow: 0 8px 28px rgba(15, 23, 42, 0.18);
        font: 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .title { font-size: 13px; font-weight: 650; }
      .badge { padding: 1px 6px; border-radius: 999px; background: #eef2ff; color: #3730a3; font-size: 11px; }
      .badge[data-state="confirmed"] { background: #e8f5e9; color: #1b5e20; }
      .badge[data-state="expired"] { background: #fdecea; color: #b42318; }
      .deadline { margin-top: 5px; color: #4b5563; font-variant-numeric: tabular-nums; }
      .label { margin-top: 9px; font-weight: 600; }
      textarea {
        box-sizing: border-box;
        width: 100%;
        min-height: 70px;
        max-height: 180px;
        margin-top: 4px;
        padding: 6px;
        border: 1px solid #c9ced6;
        border-radius: 6px;
        background: #f9fafb;
        color: #111827;
        font: 12px/1.45 ui-monospace, SFMono-Regular, Consolas, monospace;
        resize: vertical;
      }
      .row { display: flex; gap: 6px; margin-top: 6px; }
      button {
        box-sizing: border-box;
        padding: 6px 8px;
        border: 1px solid #9ca3af;
        border-radius: 6px;
        background: #ffffff;
        color: #111827;
        font: inherit;
        cursor: pointer;
      }
      button:disabled { cursor: default; opacity: 0.5; }
      .copy { background: transparent; }
      .warning {
        display: block;
        margin-top: 9px;
        padding: 7px;
        border: 1px solid #e0a040;
        border-radius: 6px;
        background: #fff8e8;
        color: #5c3b00;
      }
      .warning input { margin: 0 5px 0 0; vertical-align: -1px; }
      .confirm {
        width: 100%;
        margin-top: 8px;
        padding: 7px 8px;
        border-color: #1f2937;
        background: #1f2937;
        color: #ffffff;
        font-weight: 600;
      }
      .status { margin-top: 7px; color: #374151; white-space: pre-wrap; }
      .note { margin-top: 7px; color: #6b7280; font-size: 11px; }
      @media (prefers-color-scheme: dark) {
        .panel { border-color: #3f4652; background: #16181d; color: #e5e7eb; }
        .badge { background: #23263a; color: #c7d2fe; }
        .badge[data-state="confirmed"] { background: #17301b; color: #a7f3b4; }
        .badge[data-state="expired"] { background: #3a1d1b; color: #fca5a5; }
        .deadline { color: #9ca3af; }
        textarea { border-color: #3f4652; background: #101216; color: #e5e7eb; }
        button { border-color: #4b5563; background: #1f232b; color: #e5e7eb; }
        .warning { border-color: #9a6a20; background: #2a2213; color: #f6d58b; }
        .confirm { border-color: #e5e7eb; background: #e5e7eb; color: #111827; }
        .status { color: #d1d5db; }
        .note { color: #9ca3af; }
      }
    `;
    shadow.appendChild(style);

    const panel = createElement("section", "panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "false");
    panel.setAttribute("aria-label", "Arena 浏览器中继任务");
    panel.dataset.arenaRelay = "";

    const head = createElement("div", "head");
    head.appendChild(createElement("span", "title", "Arena 浏览器中继"));
    const badge = createElement("span", "badge", "待确认");
    head.appendChild(badge);
    panel.appendChild(head);

    const deadline = createElement("div", "deadline");
    panel.appendChild(deadline);

    const label = createElement("div", "label", "任务提示词（只读）");
    panel.appendChild(label);

    const prompt = createElement("textarea");
    prompt.readOnly = true;
    prompt.spellcheck = false;
    prompt.setAttribute("aria-label", "任务提示词");
    prompt.value = job.prompt;
    panel.appendChild(prompt);

    const row = createElement("div", "row");
    const copy = createElement("button", "copy", "复制提示词");
    copy.type = "button";
    row.appendChild(copy);
    panel.appendChild(row);

    const warning = createElement("label", "warning");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = false;
    const warningText = document.createTextNode(
      "我已知晓：Arena webdev 可能调用 deploy_project 并产生真实部署。",
    );
    warning.appendChild(checkbox);
    warning.appendChild(warningText);
    panel.appendChild(warning);

    const confirm = createElement("button", "confirm", "确认本次并填入提示词");
    confirm.type = "button";
    confirm.disabled = true;
    panel.appendChild(confirm);

    const status = createElement("div", "status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    panel.appendChild(status);

    panel.appendChild(createElement(
      "div",
      "note",
      "本扩展不会自动点击网站发送按钮。确认并填入后，请你在 Arena 页面手动点击发送一次。"
        + "断开连接只停止等待，不会撤销网页上已经发生的操作。",
    ));

    shadow.appendChild(panel);
    ui = { host, shadow, panel, badge, deadline, prompt, copy, checkbox, confirm, status };
    confirm.addEventListener("click", (event) => void onConfirmClick(event));
    copy.addEventListener("click", (event) => void onCopyClick(event));
    checkbox.addEventListener("change", updateControls);
    if (job.confirmed) {
      setStatus("已确认。请自行在 Arena 页面点击发送一次；不会代点发送。");
    } else if (job.expired) {
      setStatus("任务已超时。请断开连接后重新开始；扩展不会自动重试。");
    }
    updateControls();
    refreshDeadline();
  }

  function renderCurrentJob() {
    if (!job) return;
    if (!ui) {
      buildOverlay();
      return;
    }
    ui.prompt.value = job.prompt;
    ui.deadline.textContent = "";
    updateControls();
    refreshDeadline();
    if (job.confirmed) {
      setStatus("已确认。请自行在 Arena 页面点击发送一次；不会代点发送。");
    }
  }

  function adoptJob(value) {
    if (!isRecord(value)) return false;
    if (typeof value.jobId !== "string" || !UUID_RE.test(value.jobId)) return false;
    if (typeof value.prompt !== "string" || !value.prompt || value.prompt.length > MAX_PROMPT_CHARS) return false;
    if (!Number.isFinite(value.deadline)) return false;
    if (job && job.id !== value.jobId) return false;

    const confirmed = value.confirmed === true;
    const expired = value.expired === true || Date.now() >= value.deadline;
    if (!job) {
      job = {
        id: value.jobId,
        prompt: value.prompt,
        deadline: value.deadline,
        confirmed,
        expired,
        busy: false,
        forwarded: false,
        settled: false,
        confirmFailed: false,
      };
    } else {
      job.prompt = value.prompt;
      job.deadline = value.deadline;
      job.confirmed = job.confirmed || confirmed;
      job.expired = job.expired || expired;
    }
    renderCurrentJob();
    startTicker();
    if (job.confirmed && !job.expired) {
      sendToPage(PAGE_TYPES.PING, {});
      sendArm();
    }
    return true;
  }

  function sendArm() {
    if (!job || !job.confirmed || job.expired || job.forwarded || job.settled) return;
    sendToPage(PAGE_TYPES.ARM, { jobId: job.id, prompt: job.prompt });
  }

  function isVisible(element) {
    if (!element.isConnected) return false;
    if (element.closest("[hidden], [inert], [aria-hidden='true']")) return false;
    const style = window.getComputedStyle(element);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
      return false;
    }
    if (style.opacity !== "" && Number(style.opacity) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function editorCandidates() {
    const candidates = [];
    for (const element of document.querySelectorAll("textarea, [contenteditable]")) {
      if (!(element instanceof HTMLElement)) continue;
      if (element.tagName === "TEXTAREA") {
        if (element.disabled || element.readOnly) continue;
      } else {
        if (element.getAttribute("contenteditable") === "false") continue;
        if (!element.isContentEditable) continue;
      }
      if (!isVisible(element)) continue;
      candidates.push(element);
    }
    const editables = candidates.filter((element) => element.tagName !== "TEXTAREA");
    return candidates.filter((element) => !editables.some(
      (other) => other !== element && other.contains(element),
    ));
  }

  function hasExistingContent(element) {
    if (element.tagName === "TEXTAREA") return element.value.length > 0;
    if ((element.textContent || "").length > 0) return true;
    return Boolean(element.querySelector("img, video, audio, table, hr"));
  }

  function fillTextarea(element, prompt) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    if (!descriptor || typeof descriptor.set !== "function") {
      return { ok: false, reason: "页面输入框不支持写入" };
    }
    try {
      element.focus({ preventScroll: true });
      descriptor.set.call(element, prompt);
      element.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        composed: true,
        inputType: "insertText",
        data: prompt,
      }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      if (element.value !== prompt) {
        descriptor.set.call(element, "");
        element.dispatchEvent(new InputEvent("input", {
          bubbles: true,
          composed: true,
          inputType: "insertText",
          data: "",
        }));
        return { ok: false, reason: "页面输入框未接受提示词" };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: "页面输入框写入失败" };
    }
  }

  function fillContentEditable(element, prompt) {
    if (typeof document.execCommand !== "function") {
      return { ok: false, reason: "页面编辑器不支持插入文本" };
    }
    try {
      element.focus({ preventScroll: true });
      const selection = window.getSelection();
      if (!selection) return { ok: false, reason: "页面编辑器不可选" };
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      const inserted = document.execCommand("insertText", false, prompt);
      const actual = typeof element.innerText === "string" && element.innerText.length > 0
        ? element.innerText
        : (element.textContent || "");
      if (!inserted || actual !== prompt) {
        return { ok: false, reason: "页面编辑器未接受完整提示词" };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: "页面编辑器插入失败" };
    }
  }

  function insertPrompt(prompt) {
    const candidates = editorCandidates();
    if (candidates.length === 0) return { ok: false, reason: "未找到可见输入框" };
    if (candidates.length > 1) return { ok: false, reason: "页面输入框不唯一" };
    const element = candidates[0];
    if (hasExistingContent(element)) return { ok: false, reason: "输入框已有内容" };
    return element.tagName === "TEXTAREA"
      ? fillTextarea(element, prompt)
      : fillContentEditable(element, prompt);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to the extension-owned textarea copy path.
    }
    try {
      if (ui && ui.prompt) {
        ui.prompt.focus({ preventScroll: true });
        ui.prompt.select();
        const copied = typeof document.execCommand === "function"
          && document.execCommand("copy");
        ui.prompt.setSelectionRange(0, 0);
        return Boolean(copied);
      }
    } catch {
      // Clipboard access is optional; the prompt remains selectable manually.
    }
    return false;
  }

  async function onCopyClick(event) {
    if (!event.isTrusted || !job) return;
    const copied = await copyText(job.prompt);
    setStatus(copied
      ? "提示词已复制。请手动粘贴到 Arena 输入框；扩展不会代点发送。"
      : "复制失败。请从上方只读文本框中手动选择并复制。");
  }

  async function onConfirmClick(event) {
    if (!event.isTrusted) return;
    if (!job || !ui || job.confirmed || job.busy || job.forwarded || job.expired || job.settled) {
      return;
    }
    if (!ui.checkbox.checked) {
      setStatus("请先勾选上方风险提示。");
      return;
    }

    job.busy = true;
    updateControls();
    setStatus("正在核对页面输入框…");

    let fill;
    try {
      fill = insertPrompt(job.prompt);
    } catch {
      fill = { ok: false, reason: "页面编辑器检查失败" };
    }
    let fallbackCopied = false;
    if (!fill.ok) {
      fallbackCopied = await copyText(job.prompt);
      if (!fallbackCopied) {
        job.busy = false;
        updateControls();
        setStatus(`未能自动填入（${fill.reason}），也无法复制。请从上方只读文本框手动复制后再点击确认。`);
        return;
      }
      setStatus(`未能自动填入（${fill.reason}），提示词已复制。请手动粘贴，勿覆盖已有内容；正在请求网关确认…`);
    } else {
      setStatus("提示词已填入。请核对内容；正在请求网关确认…");
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "relay:confirm",
        jobId: job.id,
      });
      if (!response || response.ok !== true) {
        const error = response && response.error ? response.error : null;
        throw new Error(error && error.message ? error.message : "确认失败");
      }
      if (!job) return;
      job.busy = false;
      job.confirmed = true;
      updateControls();
      setStatus(fallbackCopied
        ? "已确认。请手动粘贴提示词并在 Arena 页面点击发送一次；不会代点发送。"
        : "已确认。请自行在 Arena 页面点击发送一次；不会代点发送。");
      sendToPage(PAGE_TYPES.PING, {});
      sendArm();
    } catch (error) {
      if (!job) return;
      job.busy = false;
      job.confirmFailed = true;
      updateControls();
      setStatus(`确认失败：${safeMessage(error)}。请断开连接后重新开始，扩展不会自动重试。`);
    }
  }

  function finishLater(jobId, delay) {
    setTimeout(() => {
      if (job && job.id === jobId) removeOverlay(true);
    }, delay);
  }

  async function onCaptureMessage(data) {
    if (!job || !job.confirmed || job.forwarded || job.settled || job.expired) return;
    if (typeof data.jobId !== "string" || data.jobId !== job.id) return;
    if (typeof data.id !== "string" || !UUID_RE.test(data.id)) return;
    if (typeof data.frames !== "string" || !data.frames) return;
    if (data.frames.length > MAX_FRAMES_BYTES) return;

    let byteLength;
    try {
      byteLength = new TextEncoder().encode(data.frames).byteLength;
    } catch {
      return;
    }
    if (byteLength > MAX_FRAMES_BYTES) return;

    job.forwarded = true;
    job.busy = true;
    updateControls();
    setStatus("已捕获网页响应，正在提交给本机网关…");
    disarmPage();

    try {
      const response = await chrome.runtime.sendMessage({
        type: "relay:complete",
        jobId: job.id,
        id: data.id,
        frames: data.frames,
      });
      if (!response || response.ok !== true) {
        const error = response && response.error ? response.error : null;
        throw new Error(error && error.message ? error.message : "提交失败");
      }
      if (!job) return;
      job.busy = false;
      job.settled = true;
      updateControls();
      setStatus("已完成，响应已交给本机网关。可以关闭浮层。");
      finishLater(job.id, 1500);
    } catch (error) {
      if (!job) return;
      job.busy = false;
      job.settled = true;
      updateControls();
      setStatus(`提交失败：${safeMessage(error)}。请断开连接后重新开始，扩展不会自动重试。`);
    }
  }

  async function onHookError(data) {
    if (!job || !job.confirmed || job.forwarded || job.settled) return;
    if (typeof data.jobId !== "string" || data.jobId !== job.id) return;
    if (typeof data.code !== "string" || !SAFE_ERROR_CODES.has(data.code)) return;

    job.forwarded = true;
    job.busy = true;
    updateControls();
    setStatus(`网页请求未完成（${data.code}），正在结束等待…`);
    disarmPage();

    try {
      const response = await chrome.runtime.sendMessage({
        type: "relay:fail",
        jobId: job.id,
        code: data.code,
      });
      if (!response || response.ok !== true) {
        const error = response && response.error ? response.error : null;
        throw new Error(error && error.message ? error.message : "上报失败");
      }
      if (!job) return;
      job.busy = false;
      job.settled = true;
      updateControls();
      setStatus("本次等待已结束。");
      finishLater(job.id, 1500);
    } catch (error) {
      if (!job) return;
      job.busy = false;
      job.settled = true;
      updateControls();
      setStatus(`上报失败：${safeMessage(error)}。请断开连接后重新开始。`);
    }
  }

  function onPageMessage(event) {
    if (event.source !== window || event.origin !== ORIGIN) return;
    const data = event.data;
    if (!isRecord(data) || typeof data.type !== "string") return;
    if (data.type === PAGE_TYPES.READY) {
      if (job && job.confirmed && !job.expired) sendArm();
      return;
    }
    if (data.type === PAGE_TYPES.ARMED) return;
    if (data.type === PAGE_TYPES.CAPTURE) {
      void onCaptureMessage(data);
      return;
    }
    if (data.type === PAGE_TYPES.ERROR) {
      void onHookError(data);
    }
  }

  window.addEventListener("message", onPageMessage);

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (!isRecord(message) || typeof message.type !== "string") return false;
    if (message.type === "relay:ping") {
      sendToPage(PAGE_TYPES.PING, {});
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "relay:cancel") {
      disarmPage();
      removeOverlay(true);
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === "relay:job") {
      const accepted = adoptJob(message);
      sendResponse(accepted ? { ok: true } : { ok: false, error: "job_rejected" });
      return false;
    }
    return false;
  });

  chrome.runtime.sendMessage({ type: "relay:hello" }).then((response) => {
    if (!response || response.ok !== true || !response.job) return;
    adoptJob(response.job);
  }, () => {
    // No active binding or the worker is unavailable. The popup can reconnect.
  });

  sendToPage(PAGE_TYPES.PING, {});
})();
