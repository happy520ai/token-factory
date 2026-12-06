#!/usr/bin/env node
// CCode 验收：仅显式 --probe 时临时启用账号；用独有别名防止其他提供商兜底。
// 用法：node scripts/ccode-managed.mjs [--probe]
// 不接收命令行密钥，不读取/打印账号 data；凭据继续由引擎加密托管。

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export function redact(value, secrets = []) {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets.filter(Boolean)) text = text.split(secret).join('[REDACTED]');
    return text.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
      .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]');
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      /^(?:api[_-]?key|authorization|password|secret|token|access[_-]?token|refresh[_-]?token|prefix)$/i.test(key)
        ? '[REDACTED]' : redact(item, secrets),
    ]));
  }
  return value;
}

export function summarizeKey(value) {
  return {
    plan: value.plan ?? null,
    apiCreditsRemaining: value.credits?.remaining ?? null,
    topupCreditsRemaining: value.topup_credits?.remaining ?? null,
    rpm: value.rate_limits?.requests_per_minute ?? null,
    concurrency: value.rate_limits?.concurrent_requests ?? null,
  };
}

export function classifyResponse(status, raw) {
  let events = [];
  try { events = [JSON.parse(raw)]; } catch {
    events = raw.split(/\r?\n/).filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim()).filter((line) => line && line !== '[DONE]')
      .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  }
  const error = events.find((event) => event.error)?.error;
  const errorMessage = typeof error === 'string' ? error : String(error?.message ?? '');
  const errorCode = error?.code ?? null;
  const text = events.map((event) => event.choices?.[0]?.message?.content
    ?? event.choices?.[0]?.delta?.content ?? event.output_text ?? '').filter((value) => typeof value === 'string').join('');
  return {
    success: status >= 200 && status < 300 && !error && Boolean(text.trim()),
    text: text.slice(0, 200),
    errorCode,
    errorMessage: errorMessage.slice(0, 1200),
    disableAccount: errorCode === 'plan_required' || /plan_required|free usage works in the ccode app only/i.test(errorMessage),
    usage: events.findLast((event) => event.usage)?.usage ?? null,
  };
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = join(root, 'data');
  const token = readFileSync(join(dataDir, 'admin-token.txt'), 'utf8').trim();
  const base = 'http://127.0.0.1:8480';
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const probe = process.argv.includes('--probe');
  const target = 'deepseek-v4.1-flash';
  const alias = 'ccode-deepseek-v4.1-flash';
  const db = new DatabaseSync(join(dataDir, 'engines', 'agent2api', 'agent2api.db'), { readOnly: true });
  const report = { at: new Date().toISOString(), base, probe, provider: null, gateway: null, evidence: [], cleanup: null };
  const safe = (value) => redact(value, [token]);

  async function api(path, method = 'GET', body) {
    const response = await fetch(`${base}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await response.text();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
    return parsed;
  }

  let provider;
  let account;
  let snapshot;
  let changed = false;
  let failed = false;
  try {
    const providers = (await api('/api/agent2api/custom-providers')).providers;
    const matches = providers.filter((item) => String(item.baseUrl).replace(/\/$/, '') === 'https://api.ccode.si/v1');
    if (matches.length !== 1) throw new Error(`Expected exactly one managed CCode provider, found ${matches.length}`);
    provider = matches[0];
    const accounts = db.prepare('SELECT id, provider, enabled FROM accounts WHERE provider = ?').all(provider.id);
    if (accounts.length !== 1) throw new Error(`Expected one CCode account, found ${accounts.length}`);
    account = accounts[0];
    report.provider = { id: provider.id, name: provider.name, baseUrl: provider.baseUrl, accountId: account.id, enabledBefore: Boolean(account.enabled) };
    if (!probe) return;
    snapshot = { models: provider.models ?? [], mappings: provider.mappings ?? [] };
    const unrelated = snapshot.models.some((item) => ![target, 'ccode-isolated-probe-20261129'].includes(typeof item === 'string' ? item : item.id));
    if (unrelated || snapshot.mappings.some((item) => item.alias !== alias)) {
      throw new Error('Existing CCode model configuration changed; refusing to overwrite it');
    }
    changed = true;
    await api('/api/agent2api/custom-providers/models', 'POST', {
      providerId: provider.id,
      models: [{ id: target, enabled: true, reasoning: '' }],
      mappings: [{ alias, target, enabled: true, reasoning: '' }],
    });
    await api(`/api/agent2api/accounts/${encodeURIComponent(account.id)}`, 'PATCH', { enabled: true });
    const started = Date.now();
    const response = await fetch(`${base}/gw/v1/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ model: `pool/${alias}`, messages: [{ role: 'user', content: 'Reply with exactly: CCODE_OK' }], max_tokens: 16, stream: false }),
      signal: AbortSignal.timeout(60_000),
    });
    const raw = await response.text();
    report.gateway = { status: response.status, ms: Date.now() - started, model: `pool/${alias}`, ...classifyResponse(response.status, raw) };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const rows = db.prepare('SELECT model, client_model, upstream_model, provider, account_id, status, attempts, error FROM requests WHERE ts >= ? AND provider = ? AND (model IN (?, ?) OR client_model IN (?, ?)) ORDER BY ts DESC LIMIT 3')
        .all(started - 1000, provider.id, target, alias, alias, `pool/${alias}`);
      if (rows.length) { report.evidence = rows; break; }
      await new Promise((done) => setTimeout(done, 300));
    }
    report.gateway.providerVerified = report.evidence.some((row) => row.provider === provider.id && row.account_id === account.id);
    report.gateway.success &&= report.gateway.providerVerified;
  } catch (error) {
    report.error = String(error.message);
    failed = true;
  } finally {
    if (changed && provider && account) {
      const cleanupErrors = [];
      // 始终先禁用，防止后续清理错误把已知受限的账号留在正常调度中。
      try { await api(`/api/agent2api/accounts/${encodeURIComponent(account.id)}`, 'PATCH', { enabled: false }); }
      catch (error) { cleanupErrors.push(String(error.message)); }
      try {
        const models = snapshot.models.filter((item) => (typeof item === 'string' ? item : item.id) !== 'ccode-isolated-probe-20261129');
        await api('/api/agent2api/custom-providers/models', 'POST', { providerId: provider.id, models, mappings: snapshot.mappings });
      } catch (error) { cleanupErrors.push(String(error.message)); }
      if (account.enabled && report.gateway?.success) {
        try { await api(`/api/agent2api/accounts/${encodeURIComponent(account.id)}`, 'PATCH', { enabled: true }); }
        catch (error) { cleanupErrors.push(String(error.message)); }
      }
      const stored = db.prepare('SELECT enabled FROM accounts WHERE id = ?').get(account.id);
      const finalProvider = (await api('/api/agent2api/custom-providers')).providers.find((item) => item.id === provider.id);
      report.cleanup = { accountEnabled: Boolean(stored?.enabled), modelCount: finalProvider?.models?.length ?? null, errors: cleanupErrors };
      if (cleanupErrors.length) failed = true;
    }
    db.close();
    const logDir = join(dataDir, 'logs');
    mkdirSync(logDir, { recursive: true });
    const reportPath = join(logDir, `ccode-managed-${Date.now()}.json`);
    writeFileSync(reportPath, JSON.stringify(safe(report), null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(safe({ ...report, reportPath }), null, 2));
    if (failed) process.exitCode = 1;
    else if (probe && !report.gateway?.success) process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
