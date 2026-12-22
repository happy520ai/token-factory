const DEFAULT_BASE_URL = "https://xiaohuanxiong.com";

/** Validate an xhx_token with a read-only request; this must not spend model credits. */
export async function checkRaccoonToken(token, userId, {
  fetchImpl = fetch,
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = 20_000,
} = {}) {
  if (typeof token !== "string" || !token.trim()) {
    return { ok: false, reason: "missing_token" };
  }
  const normalizedUserId = String(userId ?? "").trim();
  if (!/^\d+$/.test(normalizedUserId)) {
    return { ok: false, reason: "invalid_user_id" };
  }

  let response;
  try {
    response = await fetchImpl(new URL("/api/web/points/v1/balance", baseUrl), {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "New-Api-User": normalizedUserId,
        Accept: "application/json",
        Origin: "https://www.xiaohuanxiong.com",
        Referer: "https://www.xiaohuanxiong.com/work/home",
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    return { ok: false, reason: "network_error" };
  }

  if (!response.ok) return { ok: false, reason: `http_${response.status}` };

  let body;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  if (body?.code == null || Number(body.code) !== 0) {
    return {
      ok: false,
      reason: "upstream_rejected",
      code: body?.code != null && Number.isFinite(Number(body.code)) ? Number(body.code) : null,
    };
  }
  const data = body?.data;
  if (!data || typeof data !== "object" || !Number.isFinite(Number(data.owner_id)) ||
      String(data.owner_id) !== normalizedUserId || typeof data.available_points !== "number" || !Number.isFinite(data.available_points)) {
    return { ok: false, reason: "identity_mismatch" };
  }

  return {
    ok: true,
    ownerId: normalizedUserId,
    availablePoints: Number(data.available_points),
  };
}
