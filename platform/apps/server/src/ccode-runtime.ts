import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { CCodeError } from "./ccode.js";
import type { PlatformService } from "./service.js";

export const CCODE_VERSION = "1.12.2";
export const CCODE_MODEL = "ccodepro/deepseek-v4.1-flash-free";
const KEY_ENV = "CCODE_RUNTIME_KEY";
const UPSTREAM = "https://api.ccode.si/v1";

export interface CCodeProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number | null }) => void): { dispose(): void };
}
export interface CCodeRuntimeStatus {
  version: string;
  model: string;
  installed: boolean;
  terminalInstalled: boolean;
  configured: boolean;
  managedAccount: { id: string; label: string } | null;
  ready: boolean;
  issues: string[];
  home: string;
  workspace: string;
}
export interface CCodeRuntime {
  status(): Promise<CCodeRuntimeStatus>;
  connect(): Promise<void>;
  readonly ownerWorkspace?: boolean;
  spawn(options: { cols: number; rows: number; mode: "open" | "connect"; owner?: string }): Promise<{ process: CCodeProcess; secrets: string[] }>;
  close?(): void;
}
interface PtyModule {
  spawn(file: string, args: string[], options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> }): CCodeProcess;
}

/** Never inherit platform/admin credentials or the host's HOME into the official CLI. */
export function ccodeEnvironment(home: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && /^(path|systemroot|windir|comspec|pathext|temp|tmp|programfiles|programfiles\(x86\)|programdata|number_of_processors|processor_architecture|https?_proxy|all_proxy|no_proxy)$/i.test(key)) env[key] = value;
  }
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), TERM: "xterm-256color", NO_COLOR: "1" };
}

export function createCCodeRuntime(service: Pick<PlatformService, "config" | "adapters" | "engineKeys">): CCodeRuntime {
  const root = service.config.platformRoot;
  const home = join(service.config.dataDir, "ccode", "home");
  const workspace = join(service.config.dataDir, "ccode", "work");
  const install = join(service.config.dataDir, "tools", "ccode-cli");
  const terminal = join(service.config.dataDir, "tools", "ccode-terminal");
  const settingsFile = join(home, ".ccode", "settings.json");
  const credentialsFile = join(home, ".ccode", "credentials.json");
  const require = createRequire(join(root, "package.json"));
  let closed = false;
  const processes = new Set<CCodeProcess>();
  let snapshot: { expires: number; value: CCodeRuntimeStatus } | undefined;
  let statusPending: Promise<CCodeRuntimeStatus> | undefined;

  const binary = () => {
    const local = createRequire(join(install, "package.json"));
    const file = local.resolve(`@ccode-si/cli-${process.platform}-${process.arch}/package.json`);
    if (JSON.parse(readFileSync(file, "utf8")).version !== CCODE_VERSION) throw new CCodeError("官方 CCode 客户端版本不匹配", 503);
    const executable = join(dirname(file), "bin", process.platform === "win32" ? "ccode.exe" : "ccode");
    if (!existsSync(executable)) throw new CCodeError("官方 CCode 客户端尚未安装", 503);
    return executable;
  };
  const pty = (): PtyModule => {
    // Resolve relative to the isolated tool install, not the desktop bundle or a global package.
    const local = createRequire(join(terminal, "package.json"));
    return require(local.resolve("@lydell/node-pty")) as PtyModule;
  };
  const providerSettings = (): boolean => {
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    const provider = settings.providers?.ccodepro;
    if (provider?.type !== "openai-compat" || provider.baseUrl !== UPSTREAM || provider.apiKeyEnv !== KEY_ENV || provider.apiKey) return false;
    if (existsSync(credentialsFile)) {
      const credentials = JSON.parse(readFileSync(credentialsFile, "utf8"));
      if (credentials.providers?.ccodepro?.apiKey) return false;
    }
    return true;
  };
  const managedAccount = async () => {
    const adapter = service.adapters.agent2api;
    if (!adapter || !service.engineKeys.agent2apiApiKey) throw new CCodeError("账号引擎尚未就绪", 503);
    const providers = (await adapter.customProviders()).filter((item) => String(item.baseUrl ?? "").replace(/\/$/, "") === UPSTREAM);
    const selectedProvider = providers[0];
    if (providers.length !== 1 || !selectedProvider || typeof selectedProvider.id !== "string") throw new CCodeError("请先在托管账号中配置唯一的官方 CCode 提供商", 409);
    const provider = selectedProvider.id;
    // Gateway scheduling may be disabled for an app-only plan; the official CLI still uses its managed account.
    const accounts = (await adapter.accounts()).filter((item) => item.provider === provider);
    const account = accounts[0];
    if (accounts.length !== 1 || !account) throw new CCodeError("请保留唯一的 CCode 托管账号", 409);
    return { id: account.engineId, label: account.name, provider };
  };
  const managedKey = async () => {
    const account = await managedAccount();
    const adapter = service.adapters.agent2api!;
    const engineKey = service.engineKeys.agent2apiApiKey!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch(new URL("/api/accounts/export-files", adapter.gatewayBase), {
        method: "POST", redirect: "error", signal: controller.signal,
        headers: { authorization: `Bearer ${engineKey}`, "x-api-key": engineKey, "content-type": "application/json" },
        body: JSON.stringify({ id: account.id }),
      });
      if (!response.ok || !response.body) throw new CCodeError("无法读取此 CCode 托管账号", 503);
      const chunks: Buffer[] = [];
      let bytes = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 64 * 1024) { controller.abort(); throw new CCodeError("托管账号导出响应过大", 503); }
          chunks.push(Buffer.from(value));
        }
      } finally { reader.releaseLock(); }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const files = body.data?.files;
      const content = files?.[0]?.content;
      if (!body.success || files?.length !== 1 || files[0].id !== account.id || content?.provider !== account.provider
        || typeof content.apiKey !== "string" || !content.apiKey.trim() || content.apiKey.length > 4096) throw new CCodeError("托管账号未返回有效的 CCode Key", 503);
      return content.apiKey as string;
    } catch (error) {
      if (error instanceof CCodeError) throw error;
      throw new CCodeError("无法读取此 CCode 托管账号，请检查账号引擎", 503);
    } finally { clearTimeout(timer); }
  };
  const ensureOpen = () => { if (closed) throw new CCodeError("终端运行时已关闭", 503); };
  const start = (cols: number, rows: number, args: string[], key?: string): CCodeProcess => {
    ensureOpen();
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const env = ccodeEnvironment(home);
    if (key) env[KEY_ENV] = key;
    const child = pty().spawn(binary(), args, { name: "xterm-256color", cols, rows, cwd: resolve(workspace), env });
    processes.add(child);
    child.onExit(() => processes.delete(child));
    return child;
  };
  const clearCredentials = (key: string) => {
    let failed = false;
    for (const file of [credentialsFile, settingsFile]) {
      if (!existsSync(file)) continue;
      try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        const provider = value.providers?.ccodepro;
        if (provider?.apiKey && provider.apiKey !== key) { failed = true; continue; }
        if (provider?.apiKey) {
          delete provider.apiKey;
          writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
        }
      } catch { failed = true; }
    }
    if (failed) throw new CCodeError("凭据清理未完成，请检查独立 CCode 配置", 503);
    if (!existsSync(settingsFile)) throw new CCodeError("官方连接尚未完成", 409);
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    const provider = settings.providers?.ccodepro;
    if (provider?.type !== "openai-compat" || provider.baseUrl !== UPSTREAM) throw new CCodeError("官方连接尚未完成", 409);
    provider.apiKeyEnv = KEY_ENV;
    writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  };
  const readStatus = async (): Promise<CCodeRuntimeStatus> => {
    const issues: string[] = [];
    let installed = false, terminalInstalled = false, configured = false;
    let account: CCodeRuntimeStatus["managedAccount"] = null;
    try { binary(); installed = true; } catch { issues.push(`请安装独立的官方 CCode ${CCODE_VERSION} 客户端`); }
    try { pty(); terminalInstalled = true; } catch { issues.push("独立终端组件尚未安装或与当前系统不兼容"); }
    try { configured = providerSettings(); } catch { /* absent or invalid isolated configuration */ }
    if (!configured) issues.push("请先配置 / 信任独立工作区，再连接托管账号；不会自动授予工作区信任");
    try { const { id, label } = await managedAccount(); account = { id, label }; }
    catch (error) { issues.push(error instanceof CCodeError ? error.message : "无法读取 CCode 托管账号状态"); }
    return { version: CCODE_VERSION, model: CCODE_MODEL, installed, terminalInstalled, configured, managedAccount: account,
      ready: !closed && installed && terminalInstalled && configured && !!account, issues, home, workspace };
  };
  return {
    async status() {
      if (snapshot && snapshot.expires > Date.now()) return snapshot.value;
      if (!statusPending) statusPending = readStatus().then((value) => { snapshot = { value, expires: Date.now() + 10_000 }; return value; }).finally(() => { statusPending = undefined; });
      return statusPending;
    },
    async spawn(options) {
      ensureOpen();
      let key: string | undefined;
      if (options.mode === "open") {
        let configured = false;
        try { configured = providerSettings(); } catch { /* validated below */ }
        if (!configured) throw new CCodeError("请先连接托管账号", 409);
        key = await managedKey();
      } else {
        try { if (providerSettings()) key = await managedKey(); } catch (error) { if (error instanceof CCodeError) throw error; }
      }
      ensureOpen();
      return { process: start(options.cols, options.rows, ["--mode", "default", "--model", CCODE_MODEL], key), secrets: key ? [key] : [] };
    },
    async connect() {
      ensureOpen();
      try { if (providerSettings()) { await managedAccount(); return; } } catch (error) { if (error instanceof CCodeError) throw error; }
      const key = await managedKey();
      ensureOpen();
      const child = start(110, 35, []);
      let transcript = "", exited = false;
      const data = child.onData((chunk) => { transcript = (transcript + chunk).slice(-128 * 1024); });
      const exit = child.onExit(() => { exited = true; });
      const deadline = Date.now() + 55_000;
      const waitFor = async (pattern: RegExp) => {
        const until = Math.min(deadline, Date.now() + 15_000);
        while (!pattern.test(stripVTControlCharacters(transcript))) {
          if (closed || exited || Date.now() >= until) throw new CCodeError("官方连接未完成，请在配置终端检查信任提示或连接状态", 409);
          await delay(100);
        }
        const screen = stripVTControlCharacters(transcript);
        transcript = "";
        return screen;
      };
      try {
        const welcome = await waitFor(/CCode v|Accessing workspace/);
        if (/Accessing workspace/.test(welcome)) throw new CCodeError("请先创建「配置 / 信任工作区」会话，亲自确认独立工作区信任，再结束会话后连接托管账号", 409);
        child.write("\x10");
        await waitFor(/Search commands/);
        child.write("Connect provider"); await delay(300); child.write("\r");
        await waitFor(/1\.\s+CCode Pro/); child.write("\r");
        await waitFor(/Connect CCode Pro[\s\S]*API key/);
        child.write(key); await delay(200); child.write("\r");
        await waitFor(/Select model[\s\S]*DeepSeek V4\.1 Flash Free/);
        child.write("DeepSeek V4.1 Flash Free"); await delay(500); child.write("\r");
        await delay(2000);
      } finally {
        data.dispose(); exit.dispose();
        try { child.kill(); } catch { /* process already exited */ }
        processes.delete(child);
        transcript = "";
        snapshot = undefined;
        if (existsSync(settingsFile) || existsSync(credentialsFile)) clearCredentials(key);
      }
      if (!providerSettings()) throw new CCodeError("官方连接尚未完成", 409);
    },
    close() {
      closed = true;
      snapshot = undefined;
      for (const child of processes) { try { child.kill(); } catch { /* process already exited */ } }
      processes.clear();
    },
  };
}
