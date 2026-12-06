import assert from "node:assert/strict";
import { test } from "node:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { CCodeError } from "../src/ccode.js";
import { CCODE_MODEL, CCODE_VERSION, createCCodeRuntime, ccodeEnvironment } from "../src/ccode-runtime.js";
import type { PlatformService } from "../src/service.js";

const UPSTREAM = "https://api.ccode.si/v1";
const KEY_ENV = "CCODE_RUNTIME_KEY";
const MANAGED_KEY = "sk-managed-0123456789abcdef";
const DEFAULT_SETTINGS = {
  providers: { ccodepro: { type: "openai-compat", baseUrl: UPSTREAM, apiKeyEnv: KEY_ENV } },
};

/**
 * node-pty stub resolved from the isolated terminal tool directory. Behaviours are
 * scripted through globals because the module is require-cached for the process.
 */
const PTY_STUB = `
class StubProcess {
  constructor() {
    this.writes = []; this.resizes = []; this.killed = false;
    this.dataListeners = new Set(); this.exitListeners = new Set();
  }
  write(data) { this.writes.push(data); if (global.__ccodeScript) global.__ccodeScript(data, this); }
  resize(cols, rows) { this.resizes.push({ cols, rows }); }
  kill() { this.killed = true; }
  onData(l) { this.dataListeners.add(l); return { dispose: () => this.dataListeners.delete(l) }; }
  onExit(l) { this.exitListeners.add(l); return { dispose: () => this.exitListeners.delete(l) }; }
  emit(data) { for (const l of [...this.dataListeners]) l(data); }
  exit(code) { for (const l of [...this.exitListeners]) l({ exitCode: code }); }
}
module.exports = {
  spawn(file, args, options) {
    const proc = new StubProcess();
    proc.file = file; proc.args = args;
    proc.env = options.env; proc.cwd = options.cwd; proc.name = options.name;
    proc.cols = options.cols; proc.rows = options.rows;
    global.__ccodeSpawned = proc;
    if (global.__ccodeWelcome) setImmediate(() => proc.emit(global.__ccodeWelcome));
    return proc;
  },
};
`;

interface Fixture {
  service: Pick<PlatformService, "config" | "adapters" | "engineKeys">;
  home: string;
  workspace: string;
  settingsFile: string;
  credentialsFile: string;
  gatewayRequests: Array<{ authorization: string | undefined; body: string }>;
  setSettings(value: unknown): void;
  setCredentials(value: unknown): void;
  gatewayRespond(value: unknown | ((body: string) => unknown)): void;
  spawned(): (Record<string, unknown> & { writes: string[]; killed: boolean; env: Record<string, string>; args: string[]; file: string; cwd: string }) | undefined;
  runtime(): ReturnType<typeof createCCodeRuntime>;
  dispose(): Promise<void>;
}

async function fixture(options: {
  withCli?: boolean;
  withExecutable?: boolean;
  version?: string;
  withPty?: boolean;
  settings?: unknown;
  credentials?: unknown;
  providers?: Array<Record<string, unknown>>;
  accounts?: Array<Record<string, unknown>>;
  adapter?: Record<string, unknown> | null;
  engineKey?: string | null;
  gatewayRespond?: unknown | ((body: string) => unknown);
} = {}): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "ccode-runtime-"));
  const dataDir = join(root, "data");
  const home = join(dataDir, "ccode", "home");
  const settingsFile = join(home, ".ccode", "settings.json");
  const credentialsFile = join(home, ".ccode", "credentials.json");

  if (options.withCli !== false) {
    const pkgDir = join(dataDir, "tools", "ccode-cli", "node_modules", `@ccode-si/cli-${process.platform}-${process.arch}`);
    mkdirSync(join(pkgDir, "bin"), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@ccode-si/cli", version: options.version ?? CCODE_VERSION }));
    if (options.withExecutable !== false) {
      writeFileSync(join(pkgDir, "bin", process.platform === "win32" ? "ccode.exe" : "ccode"), "binary");
    }
  }
  if (options.withPty !== false) {
    const ptyDir = join(dataDir, "tools", "ccode-terminal", "node_modules", "@lydell", "node-pty");
    mkdirSync(ptyDir, { recursive: true });
    writeFileSync(join(ptyDir, "package.json"), JSON.stringify({ name: "@lydell/node-pty", version: "1.0.0-stub", main: "index.js" }));
    writeFileSync(join(ptyDir, "index.js"), PTY_STUB);
  }
  if (options.settings !== null) {
    mkdirSync(join(home, ".ccode"), { recursive: true });
    writeFileSync(settingsFile, JSON.stringify(options.settings ?? DEFAULT_SETTINGS));
  }
  if (options.credentials) {
    mkdirSync(join(home, ".ccode"), { recursive: true });
    writeFileSync(credentialsFile, JSON.stringify(options.credentials));
  }

  const gatewayRequests: Fixture["gatewayRequests"] = [];
  let respond: unknown = options.gatewayRespond ?? { success: true, data: { files: [{ id: "acct-1", provider: "prov-ccode", content: { provider: "prov-ccode", apiKey: MANAGED_KEY } }] } };
  const gateway = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      gatewayRequests.push({ authorization: request.headers.authorization, body });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(typeof respond === "function" ? respond(body) : respond));
    });
  });
  let gatewayBase: string | null = null;
  const gatewayReady = new Promise<void>((resolve) => {
    gateway.listen(0, "127.0.0.1", () => {
      const address = gateway.address() as { port: number };
      gatewayBase = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });

  const providers = options.providers ?? [{ id: "prov-ccode", baseUrl: UPSTREAM }];
  const accounts = options.accounts ?? [{ engineId: "acct-1", name: "官方 CCode 托管账号", provider: "prov-ccode", enabled: true, gatewayDisabled: true }];
  // The adapter is built only after the gateway stub is listening, so gatewayBase
  // is a real URL by the time the runtime reads it.
  await gatewayReady;
  const adapter = options.adapter === null
    ? null
    : {
      gatewayBase,
      customProviders: async () => providers,
      accounts: async () => accounts,
      ...(options.adapter ?? {}),
    };

  const service = {
    config: { platformRoot: root, dataDir },
    adapters: { agent2api: adapter },
    engineKeys: { agent2apiApiKey: options.engineKey === null ? null : (options.engineKey ?? "engine-key") },
  } as unknown as Pick<PlatformService, "config" | "adapters" | "engineKeys">;

  return {
    service,
    home,
    workspace: join(dataDir, "ccode", "work"),
    settingsFile,
    credentialsFile,
    gatewayRequests,
    setSettings(value: unknown) {
      mkdirSync(join(home, ".ccode"), { recursive: true });
      writeFileSync(settingsFile, JSON.stringify(value));
    },
    setCredentials(value: unknown) {
      mkdirSync(join(home, ".ccode"), { recursive: true });
      writeFileSync(credentialsFile, JSON.stringify(value));
    },
    gatewayRespond(value: unknown) { respond = value; },
    spawned() {
      return globalThis.__ccodeSpawned as Fixture["spawned"] extends () => infer T ? T : never;
    },
    runtime() {
      return createCCodeRuntime(service);
    },
    async dispose() {
      (globalThis as Record<string, unknown>).__ccodeScript = undefined;
      (globalThis as Record<string, unknown>).__ccodeWelcome = undefined;
      (globalThis as Record<string, unknown>).__ccodeSpawned = undefined;
      // Undici keeps keep-alive sockets open; drop idle connections so close resolves.
      (gateway as unknown as { closeIdleConnections?(): void }).closeIdleConnections?.();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        gateway.close(() => { clearTimeout(timer); resolve(); });
      });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const globals = globalThis as Record<string, unknown>;

/** status() degrades account errors into issues; connect()/spawn() reject hard. */
async function expectCCodeRejection(promise: Promise<unknown>, statusCode: number, message: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof CCodeError, `expected CCodeError, got ${String(error)}`);
    assert.equal(error.statusCode, statusCode);
    assert.match(error.message, message);
    return true;
  });
}

test("ccodeEnvironment pins the isolated HOME and strips ambient credentials", () => {
  const env = ccodeEnvironment("H:/iso/home", {
    PATH: "C:/Windows", SystemRoot: "C:/Windows", COMSPEC: "C:/Windows/cmd.exe", PATHEXT: ".com;.exe",
    TEMP: "C:/Temp", TMP: "C:/Temp", NUMBER_OF_PROCESSORS: "8", PROCESSOR_ARCHITECTURE: "AMD64",
    HTTPS_PROXY: "http://proxy:7890", no_proxy: "localhost",
    HOME: "C:/Users/admin", USERPROFILE: "C:/Users/admin", APPDATA: "C:/Users/admin/AppData/Roaming",
    PLATFORM_ADMIN_TOKEN: "cp_admin_leak", CCODE_RUNTIME_KEY: "key_leak", AWS_SECRET_ACCESS_KEY: "aws_leak",
    NODE_OPTIONS: "--inspect",
  });
  assert.equal(env.HOME, "H:/iso/home");
  assert.equal(env.USERPROFILE, "H:/iso/home");
  assert.equal(env.APPDATA, join("H:/iso/home", "AppData", "Roaming"));
  assert.equal(env.LOCALAPPDATA, join("H:/iso/home", "AppData", "Local"));
  assert.equal(env.XDG_CONFIG_HOME, join("H:/iso/home", ".config"));
  assert.equal(env.TERM, "xterm-256color");
  assert.equal(env.NO_COLOR, "1");
  // A whitelist keeps the official CLI functional without inheriting identity.
  assert.equal(env.PATH, "C:/Windows");
  assert.equal(env.SystemRoot, "C:/Windows");
  assert.equal(env.COMSPEC, "C:/Windows/cmd.exe");
  assert.equal(env.PATHEXT, ".com;.exe");
  assert.equal(env.TEMP, "C:/Temp");
  assert.equal(env.NUMBER_OF_PROCESSORS, "8");
  assert.equal(env.HTTPS_PROXY, "http://proxy:7890");
  assert.equal(env.no_proxy, "localhost");
  for (const leaked of ["PLATFORM_ADMIN_TOKEN", "CCODE_RUNTIME_KEY", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS"]) {
    assert.equal(env[leaked], undefined, `${leaked} must not reach the isolated CLI environment`);
  }
});

test("status reports layered issues before CLI, terminal, workspace trust and account exist", async () => {
  const env = await fixture({ withCli: false, withPty: false, settings: null, adapter: null });
  try {
    const runtime = env.runtime();
    const status = await runtime.status();
    assert.equal(status.installed, false);
    assert.equal(status.terminalInstalled, false);
    assert.equal(status.configured, false);
    assert.equal(status.managedAccount, null);
    assert.equal(status.ready, false);
    assert.equal(status.version, CCODE_VERSION);
    assert.equal(status.model, CCODE_MODEL);
    assert.equal(status.home, env.home);
    assert.equal(status.workspace, env.workspace);
    assert.ok(status.issues.some((issue) => issue.includes(CCODE_VERSION)), "issues mention the pinned CLI version");
    assert.ok(status.issues.some((issue) => issue.includes("终端")), "issues mention the terminal component");
    assert.ok(status.issues.some((issue) => issue.includes("信任")), "issues mention the workspace trust step");
    assert.ok(status.issues.some((issue) => issue.includes("托管账号") || issue.includes("账号引擎")));
  } finally {
    await env.dispose();
  }
});

test("workspace trust is only considered configured without baked-in keys", async () => {
  const env = await fixture({
    settings: { providers: { ccodepro: { type: "openai-compat", baseUrl: UPSTREAM, apiKeyEnv: KEY_ENV, apiKey: "sk-baked" } } },
  });
  try {
    const status = await env.runtime().status();
    assert.equal(status.configured, false, "an apiKey inside settings.json means the isolated config was hand-tampered");
    assert.ok(status.issues.some((issue) => issue.includes("信任")));
  } finally {
    await env.dispose();
  }

  const credentialed = await fixture({
    settings: DEFAULT_SETTINGS,
    credentials: { providers: { ccodepro: { apiKey: "sk-leftover" } } },
  });
  try {
    assert.equal((await credentialed.runtime().status()).configured, false);
  } finally {
    await credentialed.dispose();
  }

  const clean = await fixture();
  try {
    assert.equal((await clean.runtime().status()).configured, true);
  } finally {
    await clean.dispose();
  }
});

test("managed account resolution requires one upstream provider and one account regardless of gateway scheduling", async () => {
  const twoProviders = await fixture({ providers: [{ id: "a", baseUrl: UPSTREAM }, { id: "b", baseUrl: `${UPSTREAM}/` }] });
  try {
    const status = await twoProviders.runtime().status();
    assert.equal(status.managedAccount, null);
    assert.ok(status.issues.some((issue) => issue.includes("唯一的官方 CCode 提供商")));
    await expectCCodeRejection(twoProviders.runtime().connect(), 409, /唯一的官方 CCode 提供商/);
  } finally {
    await twoProviders.dispose();
  }

  // The adapter-level enabled flag no longer filters (gateway-disabled CCode accounts
  // stay usable for the official CLI): the hard rule is exactly one account per provider.
  const noAccounts = await fixture({ accounts: [] });
  try {
    const status = await noAccounts.runtime().status();
    assert.equal(status.managedAccount, null);
    assert.ok(status.issues.some((issue) => issue.includes("请保留唯一的 CCode 托管账号")));
    await expectCCodeRejection(noAccounts.runtime().connect(), 409, /请保留唯一的 CCode 托管账号/);
  } finally {
    await noAccounts.dispose();
  }

  // The gateway must remain disabled for app-only plans; the official CLI still
  // uses the unique managed account without changing its scheduling state.
  const gatewayDisabled = await fixture({
    accounts: [{ engineId: "acct-1", name: "官方 CCode 托管账号", provider: "prov-ccode", enabled: false }],
  });
  try {
    const runtime = gatewayDisabled.runtime();
    const status = await runtime.status();
    assert.deepEqual(status.managedAccount, { id: "acct-1", label: "官方 CCode 托管账号" });
    await runtime.spawn({ cols: 80, rows: 24, mode: "open" });
    assert.equal(gatewayDisabled.spawned()?.env[KEY_ENV], MANAGED_KEY);
    assert.equal(gatewayDisabled.gatewayRequests.length, 1);
  } finally {
    await gatewayDisabled.dispose();
  }

  const duplicateAccounts = await fixture({ accounts: [
    { engineId: "acct-1", name: "账号一", provider: "prov-ccode", enabled: true },
    { engineId: "acct-2", name: "账号二", provider: "prov-ccode", enabled: false },
  ] });
  try {
    const status = await duplicateAccounts.runtime().status();
    assert.equal(status.ready, false);
    assert.equal(status.managedAccount, null);
    await expectCCodeRejection(duplicateAccounts.runtime().spawn({ cols: 80, rows: 24, mode: "open" }), 409, /唯一的 CCode 托管账号/);
    assert.deepEqual(duplicateAccounts.gatewayRequests, []);
  } finally {
    await duplicateAccounts.dispose();
  }

  const noAdapter = await fixture({ adapter: null });
  try {
    const status = await noAdapter.runtime().status();
    assert.equal(status.managedAccount, null);
    assert.ok(status.issues.some((issue) => issue.includes("账号引擎尚未就绪") || issue.includes("无法读取 CCode 托管账号状态")));
    await expectCCodeRejection(noAdapter.runtime().connect(), 503, /账号引擎尚未就绪/);
  } finally {
    await noAdapter.dispose();
  }

  const noEngineKey = await fixture({ engineKey: null });
  try {
    const status = await noEngineKey.runtime().status();
    assert.equal(status.managedAccount, null);
    await expectCCodeRejection(noEngineKey.runtime().connect(), 503, /账号引擎尚未就绪/);
  } finally {
    await noEngineKey.dispose();
  }
});

test("a fully provisioned runtime is ready and the status snapshot serves repeated calls", async () => {
  const env = await fixture();
  try {
    const runtime = env.runtime();
    const first = await runtime.status();
    assert.equal(first.ready, true);
    assert.deepEqual(first.issues, []);
    const second = await runtime.status();
    assert.deepEqual(second, first, "the 10s snapshot must serve repeated status polls");
  } finally {
    await env.dispose();
  }
});

test("spawn mode=open requires workspace trust and fetches the managed key once", async () => {
  const env = await fixture({ settings: null });
  try {
    const runtime = env.runtime();
    await assert.rejects(() => runtime.spawn({ cols: 80, rows: 24, mode: "open" }), (error: unknown) => {
      assert.ok(error instanceof CCodeError);
      assert.equal(error.statusCode, 409);
      assert.match(error.message, /请先连接托管账号/);
      return true;
    });
  } finally {
    await env.dispose();
  }

  const ready = await fixture();
  try {
    await ready.runtime().spawn({ cols: 100, rows: 30, mode: "open" });
    const proc = ready.spawned();
    assert.ok(proc, "the official CLI must be spawned through the isolated PTY");
    assert.match(String(proc.file).replace(/\\/g, "/"), /bin\/ccode(\.exe)?$/);
    assert.deepEqual(proc.args, ["--mode", "default", "--model", CCODE_MODEL]);
    assert.equal(proc.env[KEY_ENV], MANAGED_KEY, "the managed key is injected via the env var the provider settings point at");
    assert.equal(proc.env.HOME, ready.home);
    assert.equal(proc.cwd, ready.workspace);
    assert.ok(existsSync(ready.workspace), "the workspace directory is created for the session");
    assert.deepEqual(ready.gatewayRequests.length, 1);
    assert.equal(ready.gatewayRequests[0]?.authorization, "Bearer engine-key");
    assert.deepEqual(JSON.parse(ready.gatewayRequests[0]?.body ?? "{}"), { id: "acct-1" });
  } finally {
    await ready.dispose();
  }
});

test("spawn mode=connect starts without a key for the first-time workspace trust flow", async () => {
  const env = await fixture({ settings: null });
  try {
    await env.runtime().spawn({ cols: 80, rows: 24, mode: "connect" });
    const proc = env.spawned();
    assert.ok(proc, "mode=connect must not be blocked before the workspace is trusted");
    assert.equal(proc.env[KEY_ENV], undefined, "no managed key is injected before the account is connected");
    assert.deepEqual(proc.args, ["--mode", "default", "--model", CCODE_MODEL]);
    assert.deepEqual(env.gatewayRequests, []);
  } finally {
    await env.dispose();
  }
});

test("managed key export failures surface as masked CCode errors", async () => {
  const unauthorized = await fixture({ gatewayRespond: { success: false } });
  try {
    await assert.rejects(() => unauthorized.runtime().spawn({ cols: 80, rows: 24, mode: "open" }), /托管账号未返回有效的 CCode Key/);
  } finally {
    await unauthorized.dispose();
  }

  const oversized = await fixture({
    gatewayRespond: { success: true, data: { files: [{ id: "acct-1", provider: "prov-ccode", content: { provider: "prov-ccode", apiKey: MANAGED_KEY, blob: "x".repeat(80 * 1024) } }] } },
  });
  try {
    await assert.rejects(() => oversized.runtime().spawn({ cols: 80, rows: 24, mode: "open" }), /托管账号导出响应过大/);
  } finally {
    await oversized.dispose();
  }

  const emptyKey = await fixture({
    gatewayRespond: { success: true, data: { files: [{ id: "acct-1", provider: "prov-ccode", content: { provider: "prov-ccode", apiKey: "   " } }] } },
  });
  try {
    await assert.rejects(() => emptyKey.runtime().spawn({ cols: 80, rows: 24, mode: "open" }), /托管账号未返回有效的 CCode Key/);
  } finally {
    await emptyKey.dispose();
  }
});

test("connect drives the official UI flow, persists apiKeyEnv and clears leftover credentials", async () => {
  const env = await fixture({ settings: null });
  try {
    globals.__ccodeWelcome = "CCode v1.12.2 — welcome";
    globals.__ccodeScript = (data: string) => {
      if (data === "\x10") setImmediate(() => (env.spawned() as unknown as { emit(data: string): void }).emit("Search commands:"));
      if (data.startsWith("Connect provider")) setImmediate(() => (env.spawned() as unknown as { emit(data: string): void }).emit("1. CCode Pro\n"));
      if (data === "\r" && (env.spawned() as unknown as { writes: string[] }).writes.length === 3) {
        setImmediate(() => (env.spawned() as unknown as { emit(data: string): void }).emit("Connect CCode Pro\nPaste your API key:"));
      }
      if (data.startsWith(MANAGED_KEY)) {
        env.setSettings(DEFAULT_SETTINGS);
        setImmediate(() => (env.spawned() as unknown as { emit(data: string): void }).emit("Select model:\n1. DeepSeek V4.1 Flash Free\n"));
      }
    };
    const runtime = env.runtime();
    await runtime.connect();
    const proc = env.spawned();
    assert.ok(proc?.writes.includes(MANAGED_KEY), "the managed key is typed into the official UI");
    assert.equal(proc?.killed, true, "the configuration child process is closed afterwards");
    const settings = JSON.parse(readFileSync(env.settingsFile, "utf8")) as { providers: { ccodepro: Record<string, unknown> } };
    assert.equal(settings.providers.ccodepro.apiKeyEnv, KEY_ENV);
    assert.equal(settings.providers.ccodepro.apiKey, undefined, "no key may be persisted inside the settings file");
    assert.equal(existsSync(env.credentialsFile), false);
    assert.equal((await runtime.status()).configured, true);
  } finally {
    await env.dispose();
  }
});

test("connect refuses when the official UI asks for workspace trust first", async () => {
  const env = await fixture({ settings: null });
  try {
    globals.__ccodeWelcome = "Accessing workspace C:\\data\\ccode\\work — needs approval";
    const runtime = env.runtime();
    await assert.rejects(() => runtime.connect(), (error: unknown) => {
      assert.ok(error instanceof CCodeError);
      assert.equal(error.statusCode, 409);
      assert.match(error.message, /亲自确认独立工作区信任/);
      return true;
    });
    assert.equal(env.spawned()?.killed, true);
    assert.equal(existsSync(env.settingsFile), false);
  } finally {
    await env.dispose();
  }
});

test("connect is a no-op when the workspace is already trusted and the account resolves", async () => {
  const env = await fixture();
  try {
    const runtime = env.runtime();
    await runtime.connect();
    assert.equal(env.spawned(), undefined, "no official UI session is spawned when everything is configured");
    assert.deepEqual(env.gatewayRequests, []);
  } finally {
    await env.dispose();
  }
});

test("an exited configuration terminal surfaces a retryable failure", async () => {
  const env = await fixture({ settings: null });
  try {
    globals.__ccodeWelcome = "CCode v1.12.2 — welcome";
    globals.__ccodeScript = () => {
      setImmediate(() => (env.spawned() as unknown as { exit(code: number): void }).exit(1));
    };
    await assert.rejects(() => env.runtime().connect(), /官方连接未完成/);
    assert.equal(env.spawned()?.killed, true);
  } finally {
    await env.dispose();
  }
});

test("version or binary mismatches block spawning with explicit issues", async () => {
  const wrongVersion = await fixture({ version: "0.0.1" });
  try {
    const status = await wrongVersion.runtime().status();
    assert.equal(status.installed, false);
    assert.ok(status.issues.some((issue) => issue.includes(CCODE_VERSION)));
    await assert.rejects(() => wrongVersion.runtime().spawn({ cols: 80, rows: 24, mode: "connect" }), /版本不匹配/);
  } finally {
    await wrongVersion.dispose();
  }

  const missingBinary = await fixture({ withExecutable: false });
  try {
    const status = await missingBinary.runtime().status();
    assert.equal(status.installed, false);
    assert.ok(status.issues.some((issue) => issue.includes("请安装独立的官方 CCode")));
    await assert.rejects(() => missingBinary.runtime().spawn({ cols: 80, rows: 24, mode: "connect" }), /尚未安装/);
  } finally {
    await missingBinary.dispose();
  }
});

test("close kills live children and refuses later work", async () => {
  const env = await fixture();
  try {
    const runtime = env.runtime();
    await runtime.spawn({ cols: 80, rows: 24, mode: "open" });
    const proc = env.spawned();
    assert.equal(proc?.killed, false);
    runtime.close();
    assert.equal(proc?.killed, true);
    await assert.rejects(() => runtime.spawn({ cols: 80, rows: 24, mode: "open" }), /终端运行时已关闭/);
    await assert.rejects(() => runtime.connect(), /终端运行时已关闭/);
  } finally {
    await env.dispose();
  }
});
