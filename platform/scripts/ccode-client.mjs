#!/usr/bin/env node
// 官方 CCode 客户端托管：独立 HOME、工作区和会话，凭据仅运行时注入，不修改全局安装。
// node scripts/ccode-client.mjs status|connect|open|models|probe
// connect 仅通过官方界面提交已托管 Key；不接受命令行密钥，不伪造客户端请求。

import { spawn } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redact } from './ccode-managed.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CCODE_VERSION = '1.12.2';
export const FREE_MODEL = 'ccodepro/deepseek-v4.1-flash-free';
export const RUNTIME_KEY_ENV = 'CCODE_RUNTIME_KEY';

export function clientPaths(base = root) {
  const dataDir = join(base, 'data');
  return {
    dataDir,
    install: join(dataDir, 'tools', 'ccode-cli'),
    terminal: join(dataDir, 'tools', 'ccode-terminal'),
    home: join(dataDir, 'ccode', 'home'),
    work: join(dataDir, 'ccode', 'work'),
    logs: join(dataDir, 'logs'),
  };
}

export function clientEnv(home, source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(path|systemroot|windir|comspec|pathext|temp|tmp|programfiles|programfiles\(x86\)|programdata|number_of_processors|processor_architecture|https?_proxy|all_proxy|no_proxy)$/i.test(key)) env[key] = value;
  }
  return {
    ...env, HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    TERM: 'xterm-256color', NO_COLOR: '1',
  };
}

export function clientBinary(paths) {
  const require = createRequire(join(paths.install, 'package.json'));
  const packageFile = require.resolve(`@ccode-si/cli-${process.platform}-${process.arch}/package.json`);
  const version = JSON.parse(readFileSync(packageFile, 'utf8')).version;
  if (version !== CCODE_VERSION) throw new Error(`Expected official CCode ${CCODE_VERSION}; installed version differs`);
  return join(dirname(packageFile), 'bin', process.platform === 'win32' ? 'ccode.exe' : 'ccode');
}

export function probeArgs(model = FREE_MODEL) {
  if (typeof model !== 'string' || !/^ccodepro\/[A-Za-z0-9._-]+-free$/.test(model)) {
    throw new Error('Probe model must be an official ccodepro/<model>-free identifier');
  }
  return ['-p', 'Do not use tools or read files. Reply with exactly: CCODE_OK', '--mode', 'plan', '--model', model];
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

export async function runClient(args, { paths = clientPaths(), timeoutMs = 90_000, interactive = false, runtimeKey } = {}) {
  const binary = clientBinary(paths);
  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.work, { recursive: true });
  const env = clientEnv(paths.home);
  if (runtimeKey) env[RUNTIME_KEY_ENV] = runtimeKey;
  return new Promise((done, reject) => {
    const child = spawn(binary, args, {
      cwd: paths.work, env, shell: false,
      windowsHide: !interactive, detached: process.platform !== 'win32',
      stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputExceeded = false;
    const timer = interactive ? undefined : setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const collect = (key, chunk) => {
      const text = chunk.toString('utf8');
      if (key === 'stdout') stdout += text;
      else stderr += text;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 256 * 1024) {
        outputExceeded = true;
        stdout = stdout.slice(0, 64 * 1024);
        stderr = stderr.slice(0, 16 * 1024);
        killTree(child);
      }
    };
    child.stdout?.on('data', (chunk) => collect('stdout', chunk));
    child.stderr?.on('data', (chunk) => collect('stderr', chunk));
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, timedOut, outputExceeded, stdout: stripVTControlCharacters(stdout), stderr: stripVTControlCharacters(stderr) });
    });
  });
}

async function managedKey(paths) {
  const { DatabaseSync } = await import('node:sqlite');
  const admin = readFileSync(join(paths.dataDir, 'admin-token.txt'), 'utf8').trim();
  const providersResponse = await fetch('http://127.0.0.1:8480/api/agent2api/custom-providers', {
    headers: { authorization: `Bearer ${admin}` }, signal: AbortSignal.timeout(30_000),
  });
  if (!providersResponse.ok) throw new Error('Cannot read managed providers');
  const providers = (await providersResponse.json()).providers.filter((item) => String(item.baseUrl).replace(/\/$/, '') === 'https://api.ccode.si/v1');
  if (providers.length !== 1) throw new Error('Expected exactly one managed CCode provider');
  const accountsDb = new DatabaseSync(join(paths.dataDir, 'engines', 'agent2api', 'agent2api.db'), { readOnly: true });
  let accounts;
  try { accounts = accountsDb.prepare('SELECT id FROM accounts WHERE provider = ?').all(providers[0].id); }
  finally { accountsDb.close(); }
  if (accounts.length !== 1) throw new Error('Expected exactly one managed CCode account');
  const db = new DatabaseSync(join(paths.dataDir, 'platform.db'), { readOnly: true });
  let stored;
  try { stored = db.prepare('SELECT value FROM kv WHERE key = ?').get('secret:agent2api_api_key'); }
  finally { db.close(); }
  if (!stored) throw new Error('Managed engine key is missing');
  const [prefix, iv, tag, ct] = stored.value.split(':');
  if (prefix !== 'v1') throw new Error('Unsupported engine key envelope');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(readFileSync(join(paths.dataDir, 'master.key'), 'utf8').trim(), 'hex'), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const engineKey = Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  // 引擎支持按账号导出；响应仅留在内存，不导出其他账号，不写明文文件。
  const response = await fetch('http://127.0.0.1:3065/api/accounts/export-files', {
    method: 'POST', headers: { authorization: `Bearer ${engineKey}`, 'x-api-key': engineKey, 'content-type': 'application/json' },
    body: JSON.stringify({ id: accounts[0].id }), signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Managed account export failed: HTTP ${response.status}`);
  const body = await response.json();
  const files = body.data?.files;
  if (!body.success || files?.length !== 1 || files[0].id !== accounts[0].id) throw new Error('Managed account export did not return the selected account');
  const account = files[0].content;
  if (account.provider !== providers[0].id || typeof account.apiKey !== 'string' || !account.apiKey.trim()) throw new Error('Selected CCode account has no API key');
  return { key: account.apiKey, accountId: accounts[0].id };
}

async function connect(paths) {
  const { key, accountId } = await managedKey(paths);
  const require = createRequire(join(paths.terminal, 'package.json'));
  const pty = require('@lydell/node-pty');
  const terminal = pty.spawn(clientBinary(paths), [], {
    name: 'xterm-256color', cols: 110, rows: 35,
    cwd: paths.work, env: clientEnv(paths.home),
  });
  let transcript = '';
  let exited = false;
  let timedOut = false;
  terminal.onData((chunk) => { transcript = (transcript + chunk).slice(-300_000); });
  terminal.onExit(() => { exited = true; });
  const screen = () => stripVTControlCharacters(transcript);
  const waitFor = async (pattern, timeout = 15_000) => {
    const start = Date.now();
    while (!pattern.test(screen())) {
      if (exited || Date.now() - start > timeout) throw new Error('Official CCode setup did not reach the expected screen');
      await new Promise((done) => setTimeout(done, 100));
    }
    const matched = screen();
    transcript = '';
    return matched;
  };
  const deadline = setTimeout(() => { timedOut = true; try { terminal.kill(); } catch {} }, 60_000);
  try {
    const welcome = await waitFor(/CCode v|Accessing workspace/);
    if (/Accessing workspace/.test(welcome)) throw new Error('Open the official client and explicitly trust the isolated workspace before connecting');
    terminal.write('\x10');
    await waitFor(/Search commands/);
    terminal.write('Connect provider');
    await new Promise((done) => setTimeout(done, 300));
    terminal.write('\r');
    await waitFor(/1\.\s+CCode Pro/);
    terminal.write('\r');
    await waitFor(/Connect CCode Pro[\s\S]*API key/);
    terminal.write(key);
    await new Promise((done) => setTimeout(done, 200));
    terminal.write('\r');
    // 官方界面负责检验并保存凭据；选定 Free 模型后连接才提交。
    await waitFor(/Select model[\s\S]*DeepSeek V4\.1 Flash Free/);
    terminal.write('DeepSeek V4.1 Flash Free');
    await new Promise((done) => setTimeout(done, 500));
    terminal.write('\r');
    await new Promise((done) => setTimeout(done, 2_000));
    console.log(JSON.stringify(redact({ accountId, timedOut, screen: screen().slice(-12_000) }, [key]), null, 2));
  } finally {
    clearTimeout(deadline);
    try { terminal.write('\x03\x03'); } catch {}
    await new Promise((done) => setTimeout(done, 800));
    try { terminal.kill(); } catch {}
    // 无论交互是否成功，都清理当前 Key 的本地明文副本。
    if (existsSync(join(paths.home, '.ccode', 'settings.json')) || existsSync(join(paths.home, '.ccode', 'credentials.json'))) configureRuntimeCredentials(paths, key);
  }
}

export function validateRuntimeSettings(settings) {
  const provider = settings.providers?.ccodepro;
  if (provider?.type !== 'openai-compat' || provider.baseUrl !== 'https://api.ccode.si/v1' || provider.apiKeyEnv !== RUNTIME_KEY_ENV || provider.apiKey) {
    throw new Error('CCode runtime settings must use the official endpoint and environment-only credentials');
  }
}

export function configureRuntimeCredentials(paths, key) {
  const configFile = join(paths.home, '.ccode', 'settings.json');
  const credentialFile = join(paths.home, '.ccode', 'credentials.json');
  const failures = [];
  // 分别清理两个文件；配置缺失或损坏时，也不能跳过另一处明文副本。
  for (const file of [credentialFile, configFile]) {
    if (!existsSync(file)) continue;
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      const provider = value.providers?.ccodepro;
      if (provider?.apiKey && provider.apiKey !== key) throw new Error('Refusing to remove a different provider key');
      if (provider?.apiKey) {
        delete provider.apiKey;
        writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      }
    } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new Error('CCode credential cleanup could not complete; check the isolated configuration');
  const settings = JSON.parse(readFileSync(configFile, 'utf8'));
  const provider = settings.providers?.ccodepro;
  if (provider?.baseUrl !== 'https://api.ccode.si/v1' || provider.type !== 'openai-compat') throw new Error('The official CCode provider was not saved');
  provider.apiKeyEnv = RUNTIME_KEY_ENV;
  validateRuntimeSettings(settings);
  writeFileSync(configFile, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

async function main() {
  const [command = 'status', model, ...extra] = process.argv.slice(2);
  if (!['status', 'connect', 'open', 'models', 'probe'].includes(command) || extra.length || (model && command !== 'probe')) {
    throw new Error('Usage: node scripts/ccode-client.mjs status|connect|open|models|probe [ccodepro/model-free]');
  }
  if (command === 'probe') probeArgs(model);
  const paths = clientPaths();
  mkdirSync(paths.home, { recursive: true });
  mkdirSync(paths.work, { recursive: true });
  if (command === 'connect') { await connect(paths); return; }
  const settingsFile = join(paths.home, '.ccode', 'settings.json');
  validateRuntimeSettings(JSON.parse(readFileSync(settingsFile, 'utf8')));
  const { key } = await managedKey(paths);
  const safe = (value) => redact(value, [key]);
  if (command === 'open') {
    const result = await runClient(['--mode', 'default', '--model', FREE_MODEL], { paths, interactive: true, runtimeKey: key });
    process.exitCode = result.code ?? 1;
    return;
  }
  if (command === 'status') {
    const version = await runClient(['--version'], { paths, timeoutMs: 15_000 });
    const config = await runClient(['config'], { paths, timeoutMs: 15_000, runtimeKey: key });
    console.log(JSON.stringify(safe({ version: version.stdout.trim(), pinnedVersion: CCODE_VERSION, home: paths.home, workspace: paths.work,
      credentialMode: 'encrypted engine store -> child environment', config: config.stdout, error: config.stderr }), null, 2));
    process.exitCode = version.code || config.code || 0;
    return;
  }
  const started = Date.now();
  const result = await runClient(command === 'models' ? ['models'] : probeArgs(model), { paths, runtimeKey: key });
  const report = safe({ at: new Date().toISOString(), command, model: command === 'probe' ? model ?? FREE_MODEL : null, ms: Date.now() - started,
    credentialMode: 'encrypted engine store -> child environment',
    success: result.code === 0 && !result.timedOut && !result.outputExceeded && (command !== 'probe' || result.stdout.trim() === 'CCODE_OK'), ...result });
  if (command === 'probe') {
    mkdirSync(paths.logs, { recursive: true });
    const reportPath = join(paths.logs, `ccode-client-${Date.now()}.json`);
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    report.reportPath = reportPath;
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.success) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(); } catch (error) { console.error(redact(String(error.message))); process.exitCode = 1; }
}
