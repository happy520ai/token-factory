const SHANGHAI_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function shanghaiDate(value = new Date()) {
  return SHANGHAI_DATE.format(value);
}

export function matchRaccoonAccount(accounts, userId) {
  if (!Array.isArray(accounts) || !/^\d+$/.test(String(userId ?? ""))) return null;
  return accounts.find((account) => String(account?.uid ?? "") === String(userId)) ?? null;
}

export function readDailyClaimEligibility(response) {
  if (!response || typeof response !== "object" || Number(response.code) !== 0) {
    return { state: "error", reason: "settings_unavailable" };
  }
  const claim = response.data?.daily_point_claim;
  if (!claim || typeof claim !== "object") {
    return { state: "error", reason: "daily_claim_missing" };
  }
  if (claim.enabled !== true) return { state: "unavailable", reason: "daily_claim_disabled" };
  if (claim.status !== "claimable") return { state: "unavailable", reason: String(claim.status || "not_claimable") };
  if (!Number.isFinite(Number(claim.points)) || Number(claim.points) <= 0) {
    return { state: "error", reason: "invalid_claim_points" };
  }
  return {
    state: "claimable",
    points: Number(claim.points),
    businessDateTimestamp: Number.isFinite(Number(claim.business_date_timestamp))
      ? Number(claim.business_date_timestamp)
      : null,
  };
}

export function hasDailyGrantToday(items, today = shanghaiDate()) {
  if (!Array.isArray(items)) return false;
  return items.some((item) => {
    if (!item || typeof item !== "object" || item.biz_type !== "daily_grant" || Number(item.points) <= 0) return false;
    const timestamp = item.grant_at || item.created_at;
    if (!timestamp) return false;
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) && shanghaiDate(date) === today;
  });
}

export function classifyDailyClaim({ settings, bills, today = shanghaiDate() }) {
  if (!bills || typeof bills !== "object" || Number(bills.code) !== 0 || !Array.isArray(bills.data?.items)) {
    return { state: "error", reason: "billing_unavailable" };
  }
  if (hasDailyGrantToday(bills.data.items, today)) return { state: "already_claimed" };
  return readDailyClaimEligibility(settings);
}

export function confirmDailyGrant({ beforePoints, afterPoints, items, today = shanghaiDate() }) {
  if (!Number.isFinite(Number(beforePoints)) || !Number.isFinite(Number(afterPoints))) {
    return { ok: false, reason: "balance_unavailable" };
  }
  const dailyGrant = Array.isArray(items) ? items.find((item) => {
    if (!item || typeof item !== "object" || item.biz_type !== "daily_grant" || Number(item.points) <= 0) return false;
    const timestamp = item.grant_at || item.created_at;
    const date = timestamp ? new Date(timestamp) : null;
    return date && Number.isFinite(date.getTime()) && shanghaiDate(date) === today;
  }) : null;
  if (!dailyGrant) return { ok: false, reason: "daily_grant_not_confirmed" };
  return {
    ok: true,
    points: Number(dailyGrant.points),
    balanceDelta: Number(afterPoints) - Number(beforePoints),
  };
}
