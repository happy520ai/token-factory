import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { installBrowserToolRelay } from "./browser-tool-page.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERRORS = new Set(["verification_required", "upstream_error", "invalid_stream", "disconnected"]);
const MAX_BYTES = 512 * 1024;
const hookSource = await readFile(new URL("./page-hook.js", import.meta.url), "utf8");

/** Call only inside the supported browser tool, with a freshly verified tab.
 * Each method performs one explicit step; nothing polls, retries, or clicks Send.
 * Confirmation requires independent operator approval, not page state alone.
 */
export function createBrowserToolSession({ tab, companionUrl, controlNonce, platformToken, fetchImpl = fetch }) {
  const base = new URL(companionUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port
    || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("loopback_companion_required");
  }
  if (typeof platformToken !== "string" || !platformToken.length || platformToken.length > 4096 || /[\r\n]/.test(platformToken)) {
    throw new Error("platform_token_required");
  }
  if (typeof controlNonce !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(controlNonce)) throw new Error("companion_nonce_required");
  if (typeof tab?.playwright?.evaluate !== "function") throw new Error("verified_browser_tool_tab_required");
  const controlToken = createHmac("sha256", platformToken)
    .update(`arena-browser-tool-control-v1\n${base.origin}\n${controlNonce}`).digest("base64url");
  platformToken = null;

  async function call(path, body = {}) {
    let response;
    try {
      response = await fetchImpl(new URL(path, base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { authorization: `Bearer ${controlToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("companion_unavailable_no_retry");
    }
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* No error-body echo. */ }
      const failure = new Error("companion_rejected_no_retry");
      failure.status = response.status;
      throw failure;
    }
    if (!response.body) throw new Error("invalid_companion_response");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) throw new Error("response_limit");
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || (path !== "/claim" && parsed.ok !== true)) throw new Error("response_shape");
      return parsed;
    } catch {
      try { await reader.cancel(); } catch { /* Best-effort bounded cleanup. */ }
      throw new Error("invalid_companion_response");
    } finally {
      reader.releaseLock();
    }
  }
  async function claim() {
    const result = await call("/claim");
    const value = result.job;
    if (value === null) return null;
    if (!value || typeof value.id !== "string" || !UUID.test(value.id)
      || typeof value.prompt !== "string" || !value.prompt.length || value.prompt.length > 100000
      || !Number.isFinite(value.deadline) || value.deadline <= Date.now()) {
      throw new Error("invalid_or_expired_companion_job");
    }
    return { id: value.id, prompt: value.prompt, deadline: value.deadline };
  }
  async function inspect() {
    const result = await tab.playwright.evaluate(() => window.__arenaBrowserToolRelay?.status() ?? null);
    if (result === null) return { phase: "page_bridge_missing", jobId: null };
    const phases = new Set(["idle", "awaiting_consent", "consented", "arming", "armed", "captured", "cancelled", "expired", "error", "finished"]);
    if (!result || !phases.has(result.phase) || (result.jobId !== null && !UUID.test(result.jobId))) {
      throw new Error("invalid_page_bridge_state");
    }
    return {
      phase: result.phase, jobId: result.jobId, hookReady: result.hookReady === true,
      deadline: Number.isFinite(result.deadline) ? result.deadline : null,
      consentedAt: Number.isFinite(result.consentedAt) ? result.consentedAt : null,
      error: ERRORS.has(result.error) ? result.error : null,
    };
  }
  async function prepare() {
    const job = await claim();
    if (!job) return { phase: "no_job", jobId: null };
    const install = new Function("job", '"use strict";if(window.location.origin!=="https://arena.ai")throw new Error("arena_origin_required");\n'
      + hookSource + "\n(" + installBrowserToolRelay.toString() + ")();\nreturn window.__arenaBrowserToolRelay.begin(job);");
    await tab.playwright.evaluate(install, job);
    return { phase: "awaiting_consent", jobId: job.id, deadline: job.deadline };
  }
  async function confirm(approval) {
    if (!approval || approval.sideEffectsAccepted !== true || typeof approval.jobId !== "string"
      || !UUID.test(approval.jobId) || typeof approval.prompt !== "string" || !approval.prompt.length) {
      throw new Error("independent_user_approval_required");
    }
    const job = await claim();
    if (!job || job.id !== approval.jobId || job.prompt !== approval.prompt) throw new Error("approval_job_mismatch");
    const state = await inspect();
    if (state.jobId !== job.id || state.phase !== "consented" || !state.hookReady
      || state.deadline !== job.deadline || state.consentedAt === null
      || state.consentedAt > Date.now() + 5000 || state.consentedAt >= job.deadline) {
      throw new Error("visible_consent_and_hook_required");
    }
    await call("/confirm", { jobId: job.id });
    await tab.playwright.evaluate((id) => window.__arenaBrowserToolRelay.arm(id), job.id);
    return { phase: "arming", jobId: job.id, manualSendRequired: true };
  }
  async function complete(jobId) {
    if (typeof jobId !== "string" || !UUID.test(jobId)) throw new Error("invalid_job_id");
    const job = await claim();
    if (!job || job.id !== jobId) throw new Error("job_mismatch");
    const capture = await tab.playwright.evaluate((id) => window.__arenaBrowserToolRelay?.take(id) ?? null, jobId);
    if (!capture) return { phase: "awaiting_capture", jobId };
    if (capture.jobId !== jobId || typeof capture.id !== "string" || !UUID.test(capture.id)
      || typeof capture.frames !== "string" || !capture.frames.length
      || Buffer.byteLength(capture.frames, "utf8") > MAX_BYTES) throw new Error("invalid_capture");
    const capturedBytes = Buffer.byteLength(capture.frames, "utf8");
    await call("/complete", { jobId, id: capture.id, frames: capture.frames });
    await tab.playwright.evaluate((id) => window.__arenaBrowserToolRelay.finish(id), jobId);
    return { phase: "completed", jobId, gatewayAccepted: true, capturedBytes };
  }
  async function abort(jobId, code = "disconnected") {
    if (typeof jobId !== "string" || !UUID.test(jobId) || !ERRORS.has(code)) throw new Error("invalid_abort");
    await call("/fail", { jobId, code });
    const state = await inspect();
    if (state.jobId === jobId) await tab.playwright.evaluate((id) => window.__arenaBrowserToolRelay.finish(id), jobId);
    return { phase: "failed", jobId, error: code };
  }
  return Object.freeze({
    async connect() { await call("/connect"); return { connected: true }; },
    prepare, inspect, confirm, complete, abort,
    async disconnect() { await call("/disconnect"); return { connected: false }; },
    async shutdown() { await call("/shutdown"); return { stopped: true }; },
  });
}
