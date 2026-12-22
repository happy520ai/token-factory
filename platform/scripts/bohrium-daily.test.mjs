import test from "node:test";
import assert from "node:assert/strict";
import { buildMinimalPaperPdf, parseArgs, parseSciXCookies, summarizeTasks } from "./bohrium-daily.mjs";

test("parseArgs parses status/run/skip/only flags", () => {
  assert.deepEqual(parseArgs([]), {
    mode: "status",
    headed: false,
    skipApp: false,
    skipClient: false,
    only: null,
    json: false,
  });
  assert.deepEqual(parseArgs(["--run", "--skip-app", "--only", "bohrium_science_space_web", "--json"]), {
    mode: "run",
    headed: false,
    skipApp: true,
    skipClient: false,
    only: "bohrium_science_space_web",
    json: true,
  });
});

test("parseSciXCookies filters valid bohrium.com cookies and drops expired/other domains", () => {
  const future = new Date(Date.now() + 86400_000).toISOString();
  const past = new Date(Date.now() - 86400_000).toISOString();
  const parsed = parseSciXCookies([
    { domain: { Suffix: "bohrium.com" }, raw_cookie: "brmToken=tok123; Path=/", expires: { AtUtc: future }, path: ["/", true] },
    { domain: { Suffix: "bohrium.com" }, raw_cookie: "expired=old; Path=/", expires: { AtUtc: past }, path: ["/", true] },
    { domain: { HostOnly: "other.example.com" }, raw_cookie: "x=1; Path=/", expires: { AtUtc: future }, path: ["/", true] },
    { domain: { HostOnly: "www.bohrium.com" }, raw_cookie: "sessionId=sid456; HttpOnly", expires: { AtUtc: future }, path: ["/", true] },
  ]);
  assert.equal(parsed.cookieHeader, "brmToken=tok123; sessionId=sid456");
  assert.equal(parsed.playwrightCookies.length, 2);
  assert.equal(parsed.playwrightCookies[0].domain, ".bohrium.com");
  assert.equal(parsed.playwrightCookies[1].domain, "www.bohrium.com");
});

test("buildMinimalPaperPdf produces valid PDF header and EOF trailer", () => {
  const buf = buildMinimalPaperPdf(["Title (Test)", "Line 2"]);
  const text = buf.toString("utf8");
  assert.ok(text.startsWith("%PDF-1.4\n"));
  assert.ok(text.includes("Title \\(Test\\)"));
  assert.ok(text.trimEnd().endsWith("%%EOF"));
});

test("summarizeTasks splits unclaimed, pending, and completed counts accurately", () => {
  const summary = summarizeTasks({
    code: 0,
    data: {
      taskDate: "2026-12-16",
      list: [
        { taskKey: "bohrium_science_space_web", titleZh: "Web", status: 1, rewardAmount: 500, completedAt: "2026-12-16T12:55:05+08:00" },
        { taskKey: "bohrium_science_space_client", titleZh: "客户端", status: 0, rewardAmount: 2000 },
        { taskKey: "bohrium_science_space_app", titleZh: "App", status: -1, rewardAmount: 500 },
      ],
    },
  });
  assert.equal(summary.taskDate, "2026-12-16");
  assert.equal(summary.total, 3);
  assert.equal(summary.completedCount, 1);
  assert.deepEqual(summary.completed, ["bohrium_science_space_web"]);
  assert.deepEqual(summary.pending, ["bohrium_science_space_client"]);
  assert.deepEqual(summary.unclaimed, ["bohrium_science_space_app"]);
  assert.equal(summary.earnedPhotons, 500);
  assert.equal(summary.totalPhotons, 3000);
  assert.equal(summary.offline, false);
});

test("summarizeTasks flags an empty task list as offline instead of silently succeeding", () => {
  const summary = summarizeTasks({ code: 0, data: { taskDate: "2026-12-16", list: [] } });
  assert.equal(summary.total, 0);
  assert.equal(summary.offline, true);
  assert.deepEqual(summary.pending, []);
  assert.equal(summary.completedCount, 0);
});
