"use strict";

/** Install through the supported browser evaluate API, after page-hook.js.
 * No credentials, network calls, native Send actions, or response execution.
 */
export function installBrowserToolRelay() {
  const ORIGIN = "https://arena.ai";
  const KEY = "__arenaBrowserToolRelay";
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const PREFIX = "arena-browser-relay/";
  const MAX_BYTES = 512 * 1024;
  const ERRORS = new Set(["verification_required", "upstream_error", "invalid_stream", "disconnected"]);
  if (window.location.origin !== ORIGIN) throw new Error("arena_origin_required");
  if (window[KEY]) return window[KEY].status();

  let job = null;
  let phase = "idle";
  let hookReady = false;
  let consentedAt = null;
  let error = null;
  let capture = null;
  let host = null;
  let statusNode = null;
  let timer = null;

  function emit(type, payload = {}) {
    window.postMessage({ type: PREFIX + type, ...payload }, ORIGIN);
  }
  function status() {
    return { jobId: job?.id ?? null, phase, deadline: job?.deadline ?? null, hookReady, consentedAt, error };
  }
  function show(text) {
    if (statusNode) statusNode.textContent = text;
  }
  function stop(next, code, text) {
    if (job) emit("disarm", { jobId: job.id });
    clearTimeout(timer);
    timer = null;
    phase = next;
    error = code;
    capture = null;
    show(text);
  }
  function current(id) {
    if (!job || job.id !== id) throw new Error("job_mismatch");
    if (Date.now() >= job.deadline) {
      stop("expired", "disconnected", "任务已过期；没有自动重试，也没有自动发送。");
      throw new Error("job_expired");
    }
  }
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function begin(value) {
    if (job) throw new Error("job_already_present");
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some((key) => !["id", "prompt", "deadline"].includes(key))
      || typeof value.id !== "string" || !UUID.test(value.id)
      || typeof value.prompt !== "string" || !value.prompt.length || value.prompt.length > 100000
      || !Number.isFinite(value.deadline) || value.deadline <= Date.now()
      || value.deadline > Date.now() + 10 * 60 * 1000) {
      throw new Error("invalid_job");
    }
    job = { id: value.id, prompt: value.prompt, deadline: value.deadline };
    phase = "awaiting_consent";
    error = null;
    consentedAt = null;
    capture = null;

    host = element("div");
    host.setAttribute("data-arena-browser-tool-relay", "");
    host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;width:360px;max-width:calc(100vw - 32px)";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = element("style", `
      :host { all: initial; }
      section { box-sizing:border-box;max-height:75vh;overflow:auto;padding:14px;border:1px solid #9ca3af;border-radius:10px;background:#fff;color:#111827;box-shadow:0 8px 28px #0f172a30;font:13px/1.5 system-ui,sans-serif; }
      h2 { margin:0 0 8px;font-size:15px; }
      p { margin:8px 0; }
      textarea { box-sizing:border-box;width:100%;height:88px;font:12px/1.4 monospace; }
      label { display:block;margin:10px 0;padding:8px;background:#fff8e8;border:1px solid #e0a040;border-radius:5px; }
      button { margin:4px 6px 4px 0;padding:7px 10px;border:1px solid #9ca3af;border-radius:5px;background:#fff;color:#111827;font:inherit;cursor:pointer; }
      button:disabled { opacity:.5;cursor:default; }
      .confirm { background:#111827;color:#fff; }
      .status { white-space:pre-wrap; }
    `);
    shadow.appendChild(style);
    const panel = element("section");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Arena 本次代理请求确认");
    panel.appendChild(element("h2", "Arena 本次代理请求"));
    panel.appendChild(element("p", "免扩展受控中继 · 本机密钥不会进入此网页"));
    const prompt = element("textarea");
    prompt.readOnly = true;
    prompt.spellcheck = false;
    prompt.value = job.prompt;
    prompt.setAttribute("aria-label", "本次任务提示词（只读）");
    panel.appendChild(prompt);
    panel.appendChild(element("p", "截止：" + new Date(job.deadline).toLocaleTimeString()));
    const copy = element("button", "复制提示词");
    copy.type = "button";
    copy.addEventListener("click", async (event) => {
      if (!event.isTrusted || !job || phase === "expired") return;
      try {
        await navigator.clipboard.writeText(job.prompt);
        show("已复制。请核对网站输入框；尚未发送。");
      } catch {
        show("复制不可用，请手动复制上方提示词；尚未发送。");
      }
    });
    panel.appendChild(copy);
    const warning = element("label");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.checked = false;
    warning.appendChild(checkbox);
    warning.appendChild(document.createTextNode("我确认仅本次请求，理解 Code 模式可能消耗额度、创建或部署测试项目。确认后仍需我点击网站原生发送按钮。"));
    panel.appendChild(warning);
    const confirm = element("button", "确认本次请求（不自动发送）");
    confirm.type = "button";
    confirm.className = "confirm";
    confirm.disabled = true;
    checkbox.addEventListener("change", (event) => {
      if (!event.isTrusted || phase !== "awaiting_consent") return;
      confirm.disabled = !checkbox.checked;
    });
    confirm.addEventListener("click", (event) => {
      if (!event.isTrusted || !checkbox.checked || confirm.disabled || phase !== "awaiting_consent") return;
      try { current(job.id); } catch { return; }
      phase = "consented";
      consentedAt = Date.now();
      confirm.disabled = true;
      checkbox.disabled = true;
      show("已确认；请等待本机中继就绪，暂勿发送。");
    });
    panel.appendChild(confirm);
    const cancel = element("button", "取消本次请求");
    cancel.type = "button";
    cancel.addEventListener("click", (event) => {
      if (!event.isTrusted || !job || ["finished", "cancelled", "expired"].includes(phase)) return;
      stop("cancelled", "disconnected", "已取消；不会自动发送或重试。");
    });
    panel.appendChild(cancel);
    statusNode = element("p", "请先核对提示词并确认；没有自动发送。");
    statusNode.className = "status";
    statusNode.setAttribute("role", "status");
    panel.appendChild(statusNode);
    shadow.appendChild(panel);
    document.documentElement.appendChild(host);
    timer = setTimeout(() => stop("expired", "disconnected", "任务已过期；没有自动重试，也没有自动发送。"), job.deadline - Date.now());
    emit("ping");
    return status();
  }
  function arm(id) {
    current(id);
    if (phase !== "consented" || !hookReady) throw new Error("consent_and_hook_required");
    phase = "arming";
    emit("arm", { jobId: job.id, prompt: job.prompt });
    return status();
  }
  function take(id) {
    current(id);
    return phase === "captured" ? { ...capture } : null;
  }
  function finish(id) {
    if (!job || job.id !== id) throw new Error("job_mismatch");
    stop("finished", null, "本次任务已结束。此状态本身不证明代理成功，请以本机网关实际返回为准。");
    job = null;
    consentedAt = null;
    host?.remove();
    host = null;
    statusNode = null;
    return status();
  }
  function onMessage(event) {
    if (event.source !== window || event.origin !== ORIGIN) return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (data.type === PREFIX + "ready") { hookReady = true; return; }
    if (!job || data.jobId !== job.id || Date.now() >= job.deadline) return;
    if (data.type === PREFIX + "armed" && phase === "arming") {
      phase = "armed";
      show("本机中继已就绪。请核对网站输入框与上方提示词完全一致，再由你点击网站原生发送按钮。仅捕获一次，不自动重试。");
    } else if (data.type === PREFIX + "capture" && phase === "armed") {
      if (typeof data.id !== "string" || !UUID.test(data.id) || typeof data.frames !== "string"
        || !data.frames.length || new TextEncoder().encode(data.frames).byteLength > MAX_BYTES) {
        stop("error", "invalid_stream", "捕获数据无效；没有重试。");
        return;
      }
      capture = { jobId: job.id, id: data.id, frames: data.frames };
      phase = "captured";
      show("已捕获匹配响应，等待本机网关验证与返回；尚不能据此认定代理成功。");
    } else if (data.type === PREFIX + "error" && phase === "armed") {
      stop("error", ERRORS.has(data.code) ? data.code : "invalid_stream", "本次响应未通过验证；没有自动重试。");
    }
  }
  function dispose() {
    if (job) finish(job.id);
    window.removeEventListener("message", onMessage);
    window.removeEventListener("pagehide", onPageHide);
    delete window[KEY];
    return { disposed: true };
  }
  function onPageHide() {
    if (job) stop("error", "disconnected", "页面已离开，本次捕获停止。");
  }
  window.addEventListener("message", onMessage);
  window.addEventListener("pagehide", onPageHide);
  window[KEY] = Object.freeze({ begin, status, arm, take, finish, dispose });
  emit("ping");
  return status();
}
