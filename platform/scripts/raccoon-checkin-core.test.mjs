import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyDailyClaim,
  confirmDailyGrant,
  hasDailyGrantToday,
  matchRaccoonAccount,
  readDailyClaimEligibility,
  shanghaiDate,
} from "./raccoon-checkin-core.mjs";

const today = "2026-12-12";
const settings = {
  code: 0,
  data: { daily_point_claim: { enabled: true, status: "claimable", points: 300, business_date_timestamp: 1797004800000 } },
};

test("matches a browser profile to its engine account using the signed-in uid", () => {
  const accounts = [{ uid: "8128206", name: "RaccoonLily" }, { uid: "8108004", name: "RaccoonJayden" }];
  assert.deepEqual(matchRaccoonAccount(accounts, "8128206"), accounts[0]);
  assert.deepEqual(matchRaccoonAccount(accounts, "8108004"), accounts[1]);
  assert.equal(matchRaccoonAccount(accounts, "9999999"), null);
  assert.equal(matchRaccoonAccount(accounts, ""), null);
});

test("reads manual daily-claim eligibility from settings", () => {
  assert.deepEqual(readDailyClaimEligibility(settings), {
    state: "claimable",
    points: 300,
    businessDateTimestamp: 1797004800000,
  });
});

test("classifies a ledger daily grant as already claimed for the Shanghai business day", () => {
  const bills = {
    code: 0,
    data: { items: [{ biz_type: "daily_grant", points: 300, grant_at: "2026-12-12T00:00:00+08:00" }] },
  };
  assert.equal(hasDailyGrantToday(bills.data.items, today), true);
  assert.deepEqual(classifyDailyClaim({ settings, bills, today }), { state: "already_claimed" });
});

test("does not confuse a negative daily-expiration entry with a new daily grant", () => {
  const bills = {
    code: 0,
    data: { items: [{ biz_type: "daily_expire", points: -300, grant_at: "2026-12-12T00:00:00+08:00" }] },
  };
  assert.equal(hasDailyGrantToday(bills.data.items, today), false);
  assert.equal(classifyDailyClaim({ settings, bills, today }).state, "claimable");
});

test("reports unavailable or malformed claim settings distinctly", () => {
  assert.deepEqual(readDailyClaimEligibility({ code: 0, data: { daily_point_claim: { enabled: false } } }), {
    state: "unavailable",
    reason: "daily_claim_disabled",
  });
  assert.deepEqual(readDailyClaimEligibility({ code: 0, data: {} }), {
    state: "error",
    reason: "daily_claim_missing",
  });
  assert.deepEqual(classifyDailyClaim({ settings, bills: { code: 500 }, today }), {
    state: "error",
    reason: "billing_unavailable",
  });
});

test("only confirms a claim when a positive daily-grant bill is present", () => {
  assert.deepEqual(confirmDailyGrant({
    beforePoints: 11,
    afterPoints: 311,
    items: [{ biz_type: "daily_grant", points: 300, created_at: "2026-12-12T12:00:00+08:00" }],
    today,
  }), { ok: true, points: 300, balanceDelta: 300 });

  assert.deepEqual(confirmDailyGrant({ beforePoints: 11, afterPoints: 11, items: [], today }), {
    ok: false,
    reason: "daily_grant_not_confirmed",
  });
});

test("formats business dates in Asia/Shanghai rather than UTC", () => {
  assert.equal(shanghaiDate(new Date("2026-12-11T16:30:00.000Z")), today);
});
