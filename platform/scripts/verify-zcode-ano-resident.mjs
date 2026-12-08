#!/usr/bin/env node
/**
 * 验收：ZCode 的 ANO MCP 工具必须常驻（不走 DeferredToolCall）。
 *
 * 背景：ZCode 在 toolSearchMode=auto 时把 MCP 工具做成「延迟工具」，模型必须用
 * DeferredToolCall({name, input}) 二次调用。非 Claude 系模型（gpt-6.x-sol 等）习惯
 * OpenAI 的 {name, parameters} 形状，会稳定报
 *   InputValidationError: The required parameter `input` is missing
 *                        An unexpected parameter `parameters` was provided
 * 且重试不自愈 —— 表现为 ANO MCP「不可用」。
 *
 * 修法：给 MCP server 配 alwaysLoad:true，工具常驻，模型直接调用。
 *
 * 断言：
 *  1. ~/.zcode/cli/config.json 里 ano.alwaysLoad === true（且 JSON 合法）
 *  2. 该字段被 agent 的配置 schema 接受（zcode.cjs 的 MCP server schema 含 alwaysLoad）
 *  3. 最近一次真实模型请求的 tools 里出现全部 7 个 mcp__ano__* 工具
 *
 * 运行：node --test platform/scripts/verify-zcode-ano-resident.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const HOME = os.homedir();
const CLI_CONFIG = path.join(HOME, '.zcode', 'cli', 'config.json');
const AGENT_BUNDLE = 'D:/zcode/resources/glm/zcode.cjs';
const ROLLOUT_DIR = path.join(HOME, '.zcode', 'cli', 'rollout');

const ANO_TOOLS = [
  'mcp__ano__audit', 'mcp__ano__brief', 'mcp__ano__explore', 'mcp__ano__note',
  'mcp__ano__recall', 'mcp__ano__track', 'mcp__ano__verify',
];

test('ZCode config.json 是合法 JSON 且 ano MCP server 存在', () => {
  const cfg = JSON.parse(fs.readFileSync(CLI_CONFIG, 'utf8'));
  const ano = cfg?.mcp?.servers?.ano;
  assert.ok(ano, `ano MCP server missing in ${CLI_CONFIG}`);
});

test('ano.alwaysLoad === true（工具常驻，不经 DeferredToolCall）', () => {
  const cfg = JSON.parse(fs.readFileSync(CLI_CONFIG, 'utf8'));
  assert.equal(cfg?.mcp?.servers?.ano?.alwaysLoad, true);
});

test('agent 的 MCP server schema 接受 alwaysLoad（升级后仍有效）', () => {
  const bundle = fs.readFileSync(AGENT_BUNDLE, 'utf8');
  const idx = bundle.indexOf('alwaysLoad');
  assert.ok(idx > 0, 'alwaysLoad not found in agent bundle');
  const window = bundle.slice(Math.max(0, idx - 900), idx + 400);
  assert.ok(window.includes('command:'), 'alwaysLoad is not part of the MCP server schema');
});

test('最近一次真实请求中 7 个 ANO 工具全部常驻', () => {
  const files = fs.readdirSync(ROLLOUT_DIR)
    .filter((f) => f.startsWith('model-io-') && f.endsWith('.jsonl'))
    .map((f) => ({ f, mtime: fs.statSync(path.join(ROLLOUT_DIR, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  assert.ok(files.length > 0, 'no model-io-*.jsonl rollout samples');

  let resident = null;
  for (const { f } of files.slice(0, 5)) {
    const lines = fs.readFileSync(path.join(ROLLOUT_DIR, f), 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const names = (JSON.parse(line).request?.body?.tools ?? []).map((t) => t.function?.name ?? t.name);
      if (names.some((n) => n?.startsWith('mcp__ano__'))) { resident = { f, names }; break; }
    }
    if (resident) break;
  }
  assert.ok(resident, 'no recent request carries mcp__ano__* in its tools array');
  const missing = ANO_TOOLS.filter((t) => !resident.names.includes(t));
  assert.deepEqual(missing, [], `missing resident tools (${resident.f})`);
});
