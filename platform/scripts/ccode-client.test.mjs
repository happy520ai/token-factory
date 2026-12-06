import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CCODE_VERSION, FREE_MODEL, RUNTIME_KEY_ENV, clientEnv, clientPaths, configureRuntimeCredentials, probeArgs, validateRuntimeSettings } from './ccode-client.mjs';

const provider = () => ({ type: 'openai-compat', baseUrl: 'https://api.ccode.si/v1', apiKeyEnv: RUNTIME_KEY_ENV, mixedFormat: true });

test('keeps installation, workspace and HOME under local data', () => {
  const base = join('test', 'platform');
  const paths = clientPaths(base);
  assert.equal(paths.install, join(base, 'data', 'tools', 'ccode-cli'));
  assert.equal(paths.home, join(base, 'data', 'ccode', 'home'));
  assert.equal(paths.work, join(base, 'data', 'ccode', 'work'));
  assert.equal(CCODE_VERSION, '1.12.2');
});

test('does not inherit unrelated credentials, runtime keys or agent configuration', () => {
  const source = { PATH: 'system-path', SystemRoot: 'windows', TEMP: 'temp', HTTPS_PROXY: 'http://proxy', OPENAI_API_KEY: 'secret', ANTHROPIC_API_KEY: 'secret', CCODE_RUNTIME_KEY: 'old-secret', NODE_OPTIONS: '--require unwanted', HOME: 'real-home', USERPROFILE: 'real-home', APPDATA: 'real-appdata', ZCODE_CONFIG: 'private' };
  const env = clientEnv(join('data', 'home'), source);
  assert.equal(env.PATH, source.PATH);
  assert.equal(env.SystemRoot, source.SystemRoot);
  assert.equal(env.HTTPS_PROXY, source.HTTPS_PROXY);
  assert.equal(env.HOME, join('data', 'home'));
  assert.equal(env.USERPROFILE, env.HOME);
  assert.equal(env.APPDATA, join(env.HOME, 'AppData', 'Roaming'));
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', RUNTIME_KEY_ENV, 'NODE_OPTIONS', 'ZCODE_CONFIG']) assert.equal(env[key], undefined);
});

test('probe pins a free model and plan mode without auto-approval or session reuse', () => {
  const args = probeArgs();
  assert.equal(args[args.indexOf('--model') + 1], FREE_MODEL);
  assert.equal(args[args.indexOf('--mode') + 1], 'plan');
  assert.ok(args[1].includes('Do not use tools or read files'));
  for (const arg of ['--yes', '-y', '-c', '-r', '--add-dir', '--fork']) assert.ok(!args.includes(arg));
});

test('probe rejects paid models, other providers, whitespace and argument injection', () => {
  for (const model of ['ccodepro/deepseek-v4.1-flash', 'openai/gpt-5', '--yes', 'ccodepro/free --yes', 'ccodepro/../free', '', null, 1]) assert.throws(() => probeArgs(model));
  assert.ok(probeArgs('ccodepro/glm-5.3-free').includes('ccodepro/glm-5.3-free'));
});

test('requires official endpoint and environment-only credentials', () => {
  assert.doesNotThrow(() => validateRuntimeSettings({ providers: { ccodepro: provider() } }));
  for (const change of [{ baseUrl: 'https://other.example/v1' }, { apiKeyEnv: 'OTHER_KEY' }, { type: 'anthropic' }, { apiKey: 'secret' }]) {
    assert.throws(() => validateRuntimeSettings({ providers: { ccodepro: { ...provider(), ...change } } }));
  }
  assert.throws(() => validateRuntimeSettings({}));
});

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'ccode-client-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const paths = clientPaths(base);
  const dir = join(paths.home, '.ccode');
  mkdirSync(dir, { recursive: true });
  return { paths, config: join(dir, 'settings.json'), credentials: join(dir, 'credentials.json') };
}

const save = (file, value) => writeFileSync(file, JSON.stringify(value));
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('removes matching plaintext copies and preserves unrelated configuration', (t) => {
  const { paths, config, credentials } = fixture(t);
  const key = 'fixture-only-ccode-key';
  save(config, { theme: 'dark', providers: { ccodepro: { ...provider(), apiKey: key }, other: { apiKey: 'unrelated' } } });
  save(credentials, { version: 1, providers: { ccodepro: { apiKey: key, label: 'keep' }, other: { apiKey: 'unrelated' } } });
  configureRuntimeCredentials(paths, key);
  assert.equal(read(config).providers.ccodepro.apiKey, undefined);
  assert.equal(read(config).providers.ccodepro.apiKeyEnv, RUNTIME_KEY_ENV);
  assert.equal(read(config).theme, 'dark');
  assert.equal(read(config).providers.other.apiKey, 'unrelated');
  assert.deepEqual(read(credentials), { version: 1, providers: { ccodepro: { label: 'keep' }, other: { apiKey: 'unrelated' } } });
  assert.doesNotThrow(() => configureRuntimeCredentials(paths, key));
});

test('cleans saved credentials even when setup did not write settings', (t) => {
  const { paths, credentials } = fixture(t);
  save(credentials, { providers: { ccodepro: { apiKey: 'fixture-key' } } });
  assert.throws(() => configureRuntimeCredentials(paths, 'fixture-key'), /ENOENT/);
  assert.equal(read(credentials).providers.ccodepro.apiKey, undefined);
});

test('cleans one copy even if the other configuration file is malformed', (t) => {
  const { paths, config, credentials } = fixture(t);
  writeFileSync(credentials, '{invalid');
  save(config, { providers: { ccodepro: { ...provider(), apiKey: 'fixture-key' } } });
  assert.throws(() => configureRuntimeCredentials(paths, 'fixture-key'), /cleanup could not complete/);
  assert.equal(read(config).providers.ccodepro.apiKey, undefined);
  assert.equal(readFileSync(credentials, 'utf8'), '{invalid');
});

test('refuses to erase another key but still cleans its own matching copy', (t) => {
  const { paths, config, credentials } = fixture(t);
  save(credentials, { providers: { ccodepro: { apiKey: 'someone-else' } } });
  save(config, { providers: { ccodepro: { ...provider(), apiKey: 'fixture-key' } } });
  assert.throws(() => configureRuntimeCredentials(paths, 'fixture-key'), /cleanup could not complete/);
  assert.equal(read(credentials).providers.ccodepro.apiKey, 'someone-else');
  assert.equal(read(config).providers.ccodepro.apiKey, undefined);
});
