export function inspectSseCompletion(body, protocol) {
  let completed = false;
  let finishReason = null;
  let error = null;

  for (const line of String(body).split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      if (protocol === "chat") completed = true;
      continue;
    }

    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;

    if (event.error) error = String(event.error.message || event.error).slice(0, 160);
    if (protocol === "responses") {
      if (event.type === "response.completed") completed = true;
      if (["response.failed", "error"].includes(event.type)) {
        error ??= String(event.response?.error?.message || event.message || event.type).slice(0, 160);
      }
    } else if (protocol === "chat") {
      const reason = event.choices?.[0]?.finish_reason;
      if (typeof reason === "string" && reason.length > 0) finishReason = reason;
    } else {
      throw new TypeError(`Unsupported SSE protocol: ${protocol}`);
    }
  }

  if (protocol === "chat" && completed && !finishReason) {
    error ??= "SSE ended with [DONE] but no finish_reason";
    completed = false;
  }

  return { completed: completed && !error, finishReason, error };
}

/** Only error surfaces, not model output, can establish a client-policy block. */
export function detectPolicyBlock(status, body, protocol) {
  if (status === 403) return /client_not_allowed/i.test(String(body ?? ""));
  if (status < 200 || status >= 300) return false;

  let eventName = "";
  for (const line of String(body ?? "").split(/\r?\n/)) {
    if (!line.trim()) {
      eventName = "";
      continue;
    }
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith("data:")) continue;
    let event;
    try {
      event = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    if (!event || typeof event !== "object") continue;
    const errorEvent = ["error", "response.failed"].includes(event.type ?? eventName);
    const errors = [event.error, event.response?.error];
    if (errorEvent) errors.push({ code: event.code, message: event.message });
    if (errors.some((error) => error != null && /client_not_allowed/i.test(JSON.stringify(error)))) return true;
  }
  return false;
}

export function policyBlockClassification(probeResults = []) {
  if (!probeResults.some((result) => result?.policyBlocked === true)) return null;
  return { classification: "probe_client_not_allowed", interactivePath: "unverified" };
}

/** Per-key failures can rotate; a global client-policy refusal cannot. */
export async function probeWithSomeKey(keys, probe) {
  let last = { ok: false, status: 0, ms: 0, error: "no key" };
  for (const key of keys.slice(0, 3)) {
    last = await probe(key);
    if (last.ok || last.policyBlocked === true) return last;
  }
  return last;
}

/** Stop every remaining inference path after the first client-policy refusal. */
export async function probePaths(keys, probes) {
  const skipped = () => ({ ok: false, status: 0, ms: 0, skipped: "client_not_allowed" });
  const direct = await probeWithSomeKey(keys, probes.direct);
  if (direct.policyBlocked === true) return { direct, proxied: skipped(), magpie: skipped() };
  const proxied = await probeWithSomeKey(keys, probes.proxied);
  const magpie = proxied.policyBlocked === true ? skipped() : await probes.magpie();
  return { direct, proxied, magpie };
}

export function classifyProbeResponse(status, body, protocol) {
  const terminal = inspectSseCompletion(body, protocol);
  const policyBlocked = detectPolicyBlock(status, body, protocol);
  return {
    ok: status >= 200 && status < 300 && terminal.completed && !policyBlocked,
    status,
    terminal: terminal.completed,
    ...(policyBlocked ? { policyBlocked: true, retryable: false } : {}),
    ...(terminal.finishReason ? { finishReason: terminal.finishReason } : {}),
    ...(!terminal.completed ? { error: terminal.error ?? "SSE ended before protocol completion" } : {}),
  };
}
