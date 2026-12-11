import { test } from "node:test";
import assert from "node:assert/strict";
import { beijingDate, interpret } from "./penguin-checkin.mjs";

const TODAY = "2026-12-11";
const session = (extra = {}) => ({
  status: 200,
  body: {
    user: { id: 7, displayName: "tester" },
    csrfToken: "csrf-1",
    dailyCheckin: { date: TODAY, claimedToday: false, userId: 7 },
    ...extra,
  },
});

test("beijingDate rolls over at UTC+8 midnight", () => {
  assert.equal(beijingDate(Date.parse("2026-12-10T15:59:59Z")), "2026-12-10");
  assert.equal(beijingDate(Date.parse("2026-12-10T16:00:00Z")), "2026-12-11");
});

test("interpret reports expired session", () => {
  assert.equal(interpret({ status: 200, body: { user: null } }, null).state, "expired");
});

test("interpret skips when session already says claimed today", () => {
  const result = interpret(session({ dailyCheckin: { date: TODAY, claimedToday: true } }), null, TODAY);
  assert.equal(result.state, "already");
});

test("interpret treats a prior date as claimable", () => {
  const result = interpret(session({ dailyCheckin: { date: "2026-12-10", claimedToday: true } }), null, TODAY);
  assert.equal(result.state, "error"); // 没给 claim 响应就不算已签，交给调用方去签
});

test("interpret maps success amounts", () => {
  const result = interpret(session(), { date: TODAY, alreadyClaimed: false, generalAmount: 0, googleCreditAmount: 0.5 }, TODAY);
  assert.equal(result.state, "success");
  assert.equal(result.google, 0.5);
});

test("interpret maps alreadyClaimed response", () => {
  assert.equal(interpret(session(), { alreadyClaimed: true, date: TODAY }, TODAY).state, "already");
});

test("interpret surfaces upstream error and zero rewards", () => {
  assert.equal(interpret(session(), { error: "Not authenticated" }, TODAY).state, "error");
  assert.equal(interpret(session(), { generalAmount: 0, googleCreditAmount: 0 }, TODAY).state, "error");
});
