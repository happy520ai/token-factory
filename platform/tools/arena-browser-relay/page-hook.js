"use strict";

/**
 * MAIN-world passive observer.
 *
 * It wraps fetch, always calls the original exactly once, and returns the
 * original promise unchanged. Only after an explicit arm message, a permitted
 * evaluation POST, and an exact prompt match does it clone that response and
 * read the clone asynchronously. It never reads cookies, request headers or
 * credentials, never replays requests and never executes response content.
 */

(() => {
  "use strict";

  const ORIGIN = "https://arena.ai";
  const EVALUATION_PATH = /^\/nextjs-api\/stream\/post-to-evaluation\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const MAX_PROMPT_CHARS = 100000;
  const MAX_FRAMES_BYTES = 512 * 1024;
  const ALLOWED_MIME = new Set([
    "text/plain",
    "text/event-stream",
    "application/x-ndjson",
    "text/x-ndjson",
  ]);
  const TYPES = Object.freeze({
    ARM: "arena-browser-relay/arm",
    DISARM: "arena-browser-relay/disarm",
    PING: "arena-browser-relay/ping",
    READY: "arena-browser-relay/ready",
    ARMED: "arena-browser-relay/armed",
    CAPTURE: "arena-browser-relay/capture",
    ERROR: "arena-browser-relay/error",
  });

  const HOOK_FLAG = "__arenaBrowserRelayHookLoaded";
  if (window[HOOK_FLAG]) return;
  window[HOOK_FLAG] = true;

  const originalFetch = window.fetch;
  if (typeof originalFetch !== "function") return;

  let armed = null;

  function emit(type, payload) {
    try {
      window.postMessage({ type, ...(payload || {}) }, ORIGIN);
    } catch {
      // A navigated-away page cannot receive the result. No retry.
    }
  }

  function postError(jobId, code) {
    emit(TYPES.ERROR, { jobId, code });
  }

  function cancelClone(clone) {
    try {
      if (clone && clone.body && typeof clone.body.cancel === "function") {
        const pending = clone.body.cancel();
        if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
      }
    } catch {
      // Bounded cleanup only; the original response is untouched.
    }
  }

  function requestInfo(input) {
    let raw = "";
    if (typeof input === "string") {
      raw = input;
    } else if (input && typeof input === "object" && typeof input.url === "string") {
      raw = input.url;
    }
    if (!raw) return null;
    try {
      const url = new URL(raw, window.location.href);
      if (url.origin !== ORIGIN
        || url.protocol !== "https:"
        || url.hostname !== "arena.ai"
        || url.port !== ""
        || url.username
        || url.password) {
        return null;
      }
      const match = EVALUATION_PATH.exec(url.pathname);
      if (!match) return null;
      return { id: match[1] };
    } catch {
      return null;
    }
  }

  function requestMethod(input, init) {
    const method = init && typeof init.method === "string"
      ? init.method
      : (input && typeof input.method === "string" ? input.method : "GET");
    return String(method).toUpperCase();
  }

  function isRequestLike(input) {
    return Boolean(input)
      && typeof input === "object"
      && typeof input.url === "string"
      && typeof input.clone === "function";
  }

  /** Reads only body.userMessage.content; all other request fields are ignored. */
  function contentFromBody(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const message = parsed.userMessage;
    if (!message || typeof message !== "object" || Array.isArray(message)) return null;
    return typeof message.content === "string" ? message.content : null;
  }

  function bodyPromiseFor(input, init) {
    if (init && typeof init === "object") {
      const body = init.body;
      if (body !== undefined) {
        if (typeof body !== "string") return null;
        return Promise.resolve().then(() => contentFromBody(body));
      }
    }
    if (!isRequestLike(input)) return null;
    try {
      const clone = input.clone();
      return clone.text().then((text) => contentFromBody(text));
    } catch {
      return null;
    }
  }

  function allowedMime(response) {
    try {
      if (!response.headers || typeof response.headers.get !== "function") return false;
      const value = response.headers.get("content-type");
      if (typeof value !== "string") return false;
      const base = value.split(";")[0].trim().toLowerCase();
      return ALLOWED_MIME.has(base);
    } catch {
      return false;
    }
  }

  async function readBounded(clone) {
    if (!clone || !clone.body || typeof clone.body.getReader !== "function") {
      cancelClone(clone);
      return null;
    }
    const reader = clone.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let text = "";
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        const chunk = result.value;
        if (!chunk || typeof chunk.byteLength !== "number") {
          const pending = reader.cancel();
          if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
          return null;
        }
        bytes += chunk.byteLength;
        if (bytes > MAX_FRAMES_BYTES) {
          const pending = reader.cancel();
          if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
          return null;
        }
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return text;
    } catch {
      try {
        const pending = reader.cancel();
        if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
      } catch {
        // The stream already failed; the original response is still untouched.
      }
      return null;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The reader is already released after cancellation.
      }
    }
  }

  async function runCapture(plan, settledPromise) {
    let content = null;
    try {
      content = await plan.bodyPromise;
    } catch {
      content = null;
    }

    if (content === null || content !== plan.arm.prompt || armed !== plan.arm) {
      settledPromise.then((settled) => cancelClone(settled.clone)).catch(() => undefined);
      return;
    }

    // Disarm before waiting for the response: one request, one capture attempt.
    armed = null;
    const settled = await settledPromise;
    const response = settled.response;

    if (settled.transportError || !response) {
      postError(plan.arm.jobId, "upstream_error");
      return;
    }
    if (response.status === 401 || response.status === 403) {
      await cancelClone(settled.clone);
      postError(plan.arm.jobId, "verification_required");
      return;
    }
    if (!response.ok) {
      await cancelClone(settled.clone);
      postError(plan.arm.jobId, "upstream_error");
      return;
    }
    if (!allowedMime(response)) {
      await cancelClone(settled.clone);
      postError(plan.arm.jobId, "invalid_stream");
      return;
    }
    if (!settled.clone) {
      postError(plan.arm.jobId, "invalid_stream");
      return;
    }

    const frames = await readBounded(settled.clone);
    if (typeof frames !== "string" || frames.length === 0) {
      postError(plan.arm.jobId, "invalid_stream");
      return;
    }

    emit(TYPES.CAPTURE, {
      jobId: plan.arm.jobId,
      id: plan.info.id,
      frames,
    });
  }

  function relayFetch(input, init) {
    let plan = null;
    try {
      const arm = armed;
      if (arm) {
        const info = requestInfo(input);
        if (info && requestMethod(input, init) === "POST") {
          const bodyPromise = bodyPromiseFor(input, init);
          if (bodyPromise) plan = { arm, info, bodyPromise };
        }
      }
    } catch {
      // Exotic getters must not break the page's native fetch. Stay passive.
      plan = null;
    }

    // The page's request is invoked exactly once and its promise is returned as-is.
    const originalPromise = Reflect.apply(originalFetch, this, arguments);

    if (plan) {
      const settledPromise = originalPromise.then(
        (response) => {
          let clone = null;
          try {
            if (response && typeof response.clone === "function") clone = response.clone();
          } catch {
            clone = null;
          }
          return { response, clone };
        },
        () => ({ response: null, clone: null, transportError: true }),
      );
      void runCapture(plan, settledPromise).catch(() => undefined);
    }

    return originalPromise;
  }

  window.fetch = relayFetch;

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== ORIGIN) return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (data.type === TYPES.ARM) {
      if (typeof data.jobId !== "string" || !UUID_RE.test(data.jobId)) return;
      if (typeof data.prompt !== "string"
        || data.prompt.length === 0
        || data.prompt.length > MAX_PROMPT_CHARS) return;
      armed = { jobId: data.jobId, prompt: data.prompt };
      emit(TYPES.ARMED, { jobId: data.jobId });
      return;
    }
    if (data.type === TYPES.DISARM) {
      if (!armed) return;
      if (data.jobId === undefined || data.jobId === armed.jobId) armed = null;
      return;
    }
    if (data.type === TYPES.PING) {
      emit(TYPES.READY, {});
    }
  });

  emit(TYPES.READY, {});
})();
