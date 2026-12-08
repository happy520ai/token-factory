import assert from "node:assert/strict";
import test from "node:test";
import { decideClaim } from "./openminds-checkin.mjs";

test("decideClaim skips when already claimed today", () => {
  assert.equal(decideClaim({ claimed_today: true, claimed_amount: 200, available: 200 }), "skip");
});

test("decideClaim skips when site disabled or balance already full", () => {
  assert.equal(decideClaim({ enabled: false, available: 200 }), "skip");
  assert.equal(decideClaim({ enabled: true, available: 0 }), "skip");
  assert.equal(decideClaim({ enabled: true, available: 0.005 }), "skip");
});

test("decideClaim claims only when enabled, not claimed, and balance is low", () => {
  assert.equal(decideClaim({ enabled: true, claimed_today: false, available: 200 }), "claim");
  assert.equal(decideClaim({ available: 0.01 }), "claim");
});

test("decideClaim handles missing status defensively", () => {
  assert.equal(decideClaim(null), "skip");
  assert.equal(decideClaim({}), "skip");
});
