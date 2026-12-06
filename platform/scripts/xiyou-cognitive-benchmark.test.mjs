import test from "node:test";
import assert from "node:assert/strict";
import { CASES } from "./xiyou-cognitive-cases.mjs";
import { parseResponse } from "./xiyou-pelican-benchmark.mjs";
import { MODELS, PARAMETERS, accepted, buildPrompt, extractAnswers, gradeAnswer, parseArgs, redact, renderReport, request, run, summarize } from "./xiyou-cognitive-benchmark.mjs";

test("fixed suite contains 20 unique questions across five domains", () => {
  assert.equal(CASES.length, 20);
  assert.equal(new Set(CASES.map((c) => c.id)).size, CASES.length);
  assert.deepEqual([...new Set(CASES.map((c) => c.category))], ["math", "logic", "code", "chinese", "instructions"]);
  assert.equal(MODELS.length, 5);
  assert.equal(PARAMETERS.temperature, 0);
  assert.equal(PARAMETERS.max_tokens, 8192);
});

test("prompt serializes only ids and questions, without solution metadata", () => {
  const content = buildPrompt([{ id: "X", prompt: "Question", expected: "SECRET_EXPECTED", rationale: "SECRET_RATIONALE" }]);
  assert.equal(content, "X\nQuestion");
  assert.ok(!content.includes("SECRET"));
});

test("all standard answers score exactly, with key order ignored", () => {
  const answer = Object.fromEntries([...CASES].reverse().map((c) => [c.id, c.expected]));
  const grade = gradeAnswer(JSON.stringify(answer), CASES);
  assert.equal(grade.correct, 20);
  assert.equal(grade.answered, 20);
  assert.equal(grade.formatPass, true);
});

test("JSON types, missing answers, extra keys and exact arrays remain distinct", () => {
  const cases = [{ id: "N", expected: null }, { id: "V", expected: [0, false, "0"] }];
  const grade = gradeAnswer('{"N":"null","V":[false,0,"0"],"extra":1}', cases);
  assert.equal(grade.correct, 0);
  assert.equal(grade.answered, 2);
  assert.equal(grade.formatPass, false);
  const missing = gradeAnswer('{"N":null}', cases);
  assert.equal(missing.correct, 1);
  assert.equal(missing.answered, 1);
  assert.equal(missing.formatPass, false);
});

test("recover one fenced object for content scoring while failing output format", () => {
  const grade = gradeAnswer('Here is the answer:\n```json\n{"X":true}\n```', [{ id: "X", expected: true }]);
  assert.equal(grade.correct, 1);
  assert.equal(grade.formatPass, false);
  assert.deepEqual(extractAnswers('Text {"X":"a}b{c\\"d"} done').answers, { X: 'a}b{c"d' });
  assert.equal(extractAnswers('{"X":true} followed by {"X":false}').answers, null);
  assert.equal(extractAnswers("not an answer").answers, null);
});

const completed = {
  status: 200, completed: true, finishReason: "stop", errors: [], content: '{"X":true}',
  responseModel: "openxlab/deepseek-v4.1-flash-1017", gateway: {},
};
const baseline = MODELS.at(-1);
test("HTTP 200 is insufficient without complete, error-free, pinned response", () => {
  assert.equal(accepted(completed, baseline), true);
  for (const patch of [
    { status: 503 }, { completed: false }, { finishReason: "length" }, { finishReason: undefined },
    { errors: [{ message: "upstream error" }] }, { content: "" }, { transportError: "timeout" },
    { responseModel: "other-model" }, { gateway: { modelFallback: "true" } },
  ]) assert.equal(accepted({ ...completed, ...patch }, baseline), false, JSON.stringify(patch));
});

test("an error in an otherwise completed SSE stream disqualifies the response", () => {
  const raw = 'data: {"model":"openxlab/deepseek-v4.1-flash-1017","choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}\n\n'
    + 'data: {"error":{"message":"late upstream failure"}}\n\ndata: [DONE]\n\n';
  const parsed = parseResponse(raw, "text/event-stream");
  assert.equal(parsed.completed, true);
  assert.equal(accepted({ ...completed, ...parsed }, baseline), false);
});

test("transport failures and incomplete runs never become complete ability scores", () => {
  const groups = [{ id: "math", cases: [{ id: "M1" }, { id: "M2" }] }, { id: "logic", cases: [{ id: "L1" }] }];
  const blocked = summarize({ batches: [] }, groups, 1);
  assert.equal(blocked.correct, 0);
  assert.equal(blocked.contentAccuracy, null);
  assert.equal(blocked.fullTestScore, null);
  const partial = summarize({ batches: [
    { category: "math", delivered: true, grade: { answered: 1, correct: 1, total: 2, formatPass: false } },
    { category: "logic", delivered: false },
  ] }, groups, 1);
  assert.equal(partial.deliveredQuestions, 2);
  assert.equal(partial.missing, 1);
  assert.equal(partial.contentAccuracy, 1);
  assert.equal(partial.deliveredScore, 0.5);
  assert.equal(partial.fullTestScore, null);
  const complete = summarize({ batches: [
    { category: "math", delivered: true, grade: { answered: 2, correct: 2, total: 2, formatPass: true } },
    { category: "logic", delivered: true, grade: { answered: 1, correct: 0, total: 1, formatPass: true } },
  ] }, groups, 1);
  assert.equal(complete.fullTestScore, 2 / 3);
});

test("request keeps model, prompt and budget unchanged and records stream evidence", async () => {
  let sent;
  const raw = 'data: {"model":"openxlab/deepseek-v4.1-flash-1017","choices":[{"delta":{"content":"{\\\"ready\\\":true}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const result = await request(baseline, [{ role: "user", content: "FIXED QUESTION" }], {
    token: "local-test-token",
    fetchImpl: async (url, options) => {
      sent = { url, body: JSON.parse(options.body), headers: options.headers };
      return new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.equal(sent.body.model, baseline.route);
  assert.deepEqual(sent.body.messages, [{ role: "user", content: "FIXED QUESTION" }]);
  assert.equal(sent.body.max_tokens, PARAMETERS.max_tokens);
  assert.equal(sent.body.temperature, PARAMETERS.temperature);
  assert.equal(result.delivered, true);
  assert.equal(result.content, '{"ready":true}');
  assert.ok(result.firstContentMs !== null);
});

test("redaction protects exact local token and sk-style keys", () => {
  assert.equal(redact("local-test-token sk-abc123-secret", "local-test-token"), "[REDACTED] [REDACTED]");
});

test("command line accepts only configured models and supported options", () => {
  assert.deepEqual(parseArgs(["--models", baseline.id, "--rounds", "2", "--timeout-ms", "300000", "--preflight-timeout-ms", "180000"]),
    { models: [baseline], rounds: 2, timeoutMs: 300000, preflightTimeoutMs: 180000 });
  assert.throws(() => parseArgs(["--models", "unknown"]), /Unknown model/);
  assert.throws(() => parseArgs(["--models", baseline.id + "," + baseline.id]), /Duplicate/);
  assert.throws(() => parseArgs(["--rounds"]), /Missing value/);
  assert.throws(() => parseArgs(["--unsupported", "1"]), /Unknown option/);
});

test("timeout options reject invalid or unbounded values", async () => {
  for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "600001"]) {
    for (const key of ["--timeout-ms", "--preflight-timeout-ms"]) {
      assert.throws(() => parseArgs([key, value]), /integer from 1 to 600000/);
    }
    for (const key of ["timeoutMs", "preflightTimeoutMs"]) {
      await assert.rejects(run({ [key]: Number(value) }), /integer from 1 to 600000/);
    }
  }
  assert.deepEqual(parseArgs(["--timeout-ms", "600000", "--preflight-timeout-ms", "1"]),
    { timeoutMs: 600000, preflightTimeoutMs: 1 });
  await assert.rejects(run({ timeoutMs: 180000, preflightTimeoutMs: 240000 }), /must not exceed timeoutMs/);
});

test("human-readable reports distinguish default and extended delivery windows", () => {
  const report = { startedAt: "2026-11-29T16:00:00.000Z", rounds: 1, parameters: PARAMETERS, groups: [], models: [], suiteHash: "test" };
  assert.match(renderReport(report), /预检 70 秒，正式题组 150 秒/);
  assert.match(renderReport({ ...report, timeoutMs: 300000, preflightTimeoutMs: 180000 }), /预检 180 秒，正式题组 300 秒/);
});
