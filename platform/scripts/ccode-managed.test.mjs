import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyResponse, redact, summarizeKey } from './ccode-managed.mjs';

test('redacts credentials recursively without hiding usage metrics', () => {
  const key = 'sk-test-abcdefghijklmnopqrstuvwxyz';
  const result = redact({ apiKey: key, nested: { authorization: `Bearer ${key}`, message: `Rejected ${key}` }, usage: { input_tokens: 10 }, prefix: 'sk-test' }, [key]);
  assert.equal(result.apiKey, '[REDACTED]');
  assert.equal(result.nested.authorization, '[REDACTED]');
  assert.equal(result.nested.message, 'Rejected [REDACTED]');
  assert.equal(result.prefix, '[REDACTED]');
  assert.equal(result.usage.input_tokens, 10);
});

test('does not expose unknown API keys embedded in errors', () => {
  assert.equal(redact('key sk-other-abcdefghijklmnopqrstuvwxyz failed'), 'key [REDACTED] failed');
});

test('keeps external API credit separate from free app windows', () => {
  const result = summarizeKey({ plan: 'free', credits: { remaining: 0 }, topup_credits: { remaining: 0 }, rate_limits: { requests_per_minute: 30, concurrent_requests: 4 } });
  assert.deepEqual(result, { plan: 'free', apiCreditsRemaining: 0, topupCreditsRemaining: 0, rpm: 30, concurrency: 4 });
});

test('marks missing metadata as null rather than guessing', () => {
  assert.deepEqual(summarizeKey({}), { plan: null, apiCreditsRemaining: null, topupCreditsRemaining: null, rpm: null, concurrency: null });
});

test('recognizes upstream paid-plan rejection', () => {
  const result = classifyResponse(403, JSON.stringify({ error: { code: 'plan_required', message: 'Free usage works in the CCode app only.' } }));
  assert.equal(result.success, false);
  assert.equal(result.errorCode, 'plan_required');
  assert.equal(result.disableAccount, true);
});

test('does not mislabel transient errors as a plan restriction', () => {
  const result = classifyResponse(503, JSON.stringify({ error: { code: 'unavailable', message: 'Try later' } }));
  assert.equal(result.success, false);
  assert.equal(result.disableAccount, false);
});

test('requires actual output text for success', () => {
  assert.equal(classifyResponse(200, JSON.stringify({ choices: [{ message: { content: '' } }] })).success, false);
  const result = classifyResponse(200, JSON.stringify({ choices: [{ message: { content: 'CCODE_OK' } }], usage: { total_tokens: 12 } }));
  assert.equal(result.success, true);
  assert.equal(result.text, 'CCODE_OK');
  assert.equal(result.usage.total_tokens, 12);
});

test('reads SSE output and detects errors even with HTTP 200', () => {
  const success = classifyResponse(200, 'data: {"choices":[{"delta":{"content":"CCODE_"}}]}\n\ndata: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
  assert.equal(success.success, true);
  assert.equal(success.text, 'CCODE_OK');
  const failure = classifyResponse(200, 'data: {"error":{"code":"plan_required","message":"Paid plan required"}}\n\n');
  assert.equal(failure.success, false);
  assert.equal(failure.disableAccount, true);
});

test('does not accept partial SSE output followed by an error', () => {
  const result = classifyResponse(200, 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"code":"plan_required","message":"Paid plan required"}}\n\n');
  assert.equal(result.success, false);
  assert.equal(result.text, 'partial');
  assert.equal(result.disableAccount, true);
});
