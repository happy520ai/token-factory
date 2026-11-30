import test from "node:test";
import assert from "node:assert/strict";
import { easeMetricProgress, METRIC_TWEEN_MS } from "../src/workboard-motion.js";

test("metric easing starts smoothly, finishes exactly and respects reduced motion", () => {
  assert.equal(easeMetricProgress(0), 0);
  assert.ok(easeMetricProgress(METRIC_TWEEN_MS / 2) > 0 && easeMetricProgress(METRIC_TWEEN_MS / 2) < 1);
  assert.equal(easeMetricProgress(METRIC_TWEEN_MS), 1);
  assert.equal(easeMetricProgress(METRIC_TWEEN_MS + 5000), 1);
  assert.equal(easeMetricProgress(0, true), 1);
  assert.equal(easeMetricProgress(METRIC_TWEEN_MS / 2, true), 1);
});

test("negative or invalid elapsed time cannot produce out-of-range progress", () => {
  for (const elapsed of [-1, Number.NaN, Infinity]) {
    const progress = easeMetricProgress(elapsed);
    assert.equal(progress, elapsed === Infinity ? 1 : 0);
    assert.ok(progress >= 0 && progress <= 1);
  }
});
