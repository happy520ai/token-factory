const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { transformSync } = require("esbuild");
const desktopDir = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(desktopDir, "main.js"), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function launch(options = {}) {
  const launchOptions = options;
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: !!options.packaged,
    setName() {},
    getPath: (name) => name === "desktop" ? path.join(desktopDir, "fake-desktop") : path.join(desktopDir, "fake-user-data"),
    requestSingleInstanceLock: () => options.lock !== false,
    whenReady: () => Promise.resolve(),
    quit() {
      let prevented = false;
      app.emit("before-quit", { preventDefault() { prevented = true; } });
      if (!prevented) state.quits++;
    },
  });
  const state = { app, windows: [], forks: [], dialogs: [], external: [], directories: [],
    shortcuts: [], messages: [], quits: 0, menu: null, timers: new Map(), fetches: [] };
  class Window extends EventEmitter {
    constructor(config) {
      super(); this.config = config; this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = (handler) => { this.openHandler = handler; };
      this.urls = []; this.minimized = false; state.windows.push(this);
    }
    isDestroyed() { return false; }
    isMinimized() { return this.minimized; }
    restore() { this.minimized = false; this.restored = true; }
    show() { this.shown = true; }
    focus() { this.focused = true; }
    async loadFile(file) { this.file = file; this.emit("ready-to-show"); }
    async loadURL(url) {
      if (options.loadFailure) throw new Error("load failed");
      this.urls.push(url);
    }
  }
  vm.runInNewContext(source, {
    require(name) {
      if (name === "electron") return {
        app, BrowserWindow: Window,
        utilityProcess: { fork(entry, args, config) {
          const child = new EventEmitter();
          Object.assign(child, { messages: [], kills: 0,
            postMessage(message) {
              if (options.closedIPC) throw new Error("channel closed");
              this.messages.push(message);
            },
            kill() { this.kills++; },
          });
          state.forks.push({ child, entry, args, config }); return child;
        } },
        dialog: {
          showErrorBox: (title, message) => state.dialogs.push({ title, message }),
          showMessageBox: async (targetOrOptions, maybeOptions) => {
            const options = maybeOptions ?? targetOrOptions;
            state.messages.push(options);
            return { response: options.response ?? 1 };
          },
        },
        Menu: { buildFromTemplate: (menu) => menu, setApplicationMenu: (menu) => { state.menu = menu; } },
        shell: {
          openExternal: async (url) => { state.external.push(url); },
          openPath: async (directory) => { state.directories.push(directory); return ""; },
          writeShortcutLink: (shortcutPath, operation, options) => { state.shortcuts.push({ shortcutPath, operation, options }); return true; },
        },
      };
      if (name === "node:fs") return {
        mkdirSync() {},
        existsSync: (file) => !options.missing?.(file),
      };
      return require(name);
    },
    process: { env: { ...options.env }, platform: "win32", execPath: path.join(desktopDir, "fake-resources", "Coding Hub.exe"), resourcesPath: path.join(desktopDir, "fake-resources") },
    __dirname: desktopDir, URL, console,
    AbortSignal,
    fetch: async (url, options) => {
      state.fetches.push({ url: String(url), options });
      if (options?.signal?.aborted) throw new Error("aborted");
      const existing = launchOptions.existingBackend === true;
      const response = existing
        ? String(url).endsWith("/api/status")
          ? { ok: false, status: 401, async json() { return { error: "unauthorized" }; } }
          : { ok: true, status: 200, async json() { return String(url).endsWith("/api/session") ? { authenticated: false } : { ok: true }; } }
        : { ok: false, status: 404, async json() { return {}; } };
      return Promise.race([
        options?.signal?.aborted ? Promise.reject(new Error("aborted")) : new Promise((resolve) => options?.signal?.addEventListener("abort", () => resolve({ ok: false }), { once: true })),
        Promise.resolve(response),
      ]);
    },
    setTimeout(fn, ms) { const id = Symbol(); state.timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { state.timers.delete(id); },
  }, { filename: "main.js" });
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return state;
}
function childOf(state) { return state.forks[0].child; }
function ready(state, url = "http://127.0.0.1:8480/") { childOf(state).emit("message", { type: "ready", url }); }
function timer(state, ms) { return [...state.timers.values()].find((entry) => entry.ms === ms); }

test("shows isolated loading page before the owned child becomes ready", async () => {
  const s = await launch(); const w = s.windows[0];
  assert.equal(w.shown, true);
  assert.equal(w.file, path.join(desktopDir, "loading.html"));
  assert.equal(w.config.webPreferences.sandbox, true);
  assert.equal(w.config.webPreferences.nodeIntegration, false);
  assert.equal(w.config.webPreferences.contextIsolation, true);
  assert.equal(w.urls.length, 0);
  ready(s, "http://127.0.0.1:9999/");
  assert.equal(w.urls.length, 0, "wrong child URL cannot unlock the window");
  ready(s); await tick();
  assert.deepEqual(w.urls, ["http://127.0.0.1:8480/"]);
  assert.equal(timer(s, 90_000), undefined);
  ready(s); assert.equal(w.urls.length, 1, "duplicate readiness is ignored");
});

test("packaged desktop attaches to an existing Web backend and does not fork a duplicate engine set", async () => {
  const s = await launch({ packaged: true, existingBackend: true });
  assert.equal(s.fetches.filter((item) => item.url.includes("/api/healthz")).length, 1);
  assert.equal(s.forks.length, 0);
  assert.deepEqual(s.windows[0].urls, ["http://127.0.0.1:8480/?desktop=1"]);
  assert.match(s.menu[0].submenu[1].label, /打开 Web 版/);
  s.menu[0].submenu[1].click();
  assert.equal(s.external[0], "http://127.0.0.1:8480/");
  assert.equal(s.messages.length, 0);
});

test("development server mode remains independent", async () => {
  const s = await launch({ packaged: false });
  assert.equal(s.forks.length, 1);
});

test("second process does not create a window or server", async () => {
  const s = await launch({ lock: false });
  assert.equal(s.forks.length, 0); assert.equal(s.windows.length, 0); assert.equal(s.quits, 1);
});

test("repeated launch restores and focuses the original window", async () => {
  const s = await launch(); const w = s.windows[0]; w.minimized = true; w.focused = false;
  s.app.emit("second-instance");
  assert.equal(w.restored, true); assert.equal(w.focused, true); assert.equal(s.forks.length, 1);
});

test("invalid ports and missing bundle/UI display actionable errors", async () => {
  for (const options of [
    { env: { PLATFORM_PORT: "0" } }, { env: { PLATFORM_PORT: "nope" } },
    { env: { PLATFORM_PORT: "65536" } },
    { missing: (file) => file.endsWith("server.cjs") },
    { missing: (file) => file.endsWith("index.html") },
  ]) {
    const s = await launch(options);
    assert.equal(s.forks.length, 0); assert.equal(s.dialogs.length, 1); assert.equal(s.quits, 1);
  }
});

test("custom data directory, UI and port propagate to the child and window", async () => {
  const s = await launch({ packaged: true, env: {
    PLATFORM_PORT: "8567", PLATFORM_DATA_DIR: "custom-data", PLATFORM_UI_DIR: "custom-ui",
  } });
  assert.equal(s.forks[0].config.env.PLATFORM_PORT, "8567");
  assert.equal(s.forks[0].config.env.PLATFORM_HOST, "127.0.0.1");
  assert.equal(s.forks[0].config.env.PLATFORM_DATA_DIR, path.resolve("custom-data"));
  assert.equal(s.forks[0].config.env.PLATFORM_UI_DIR, "custom-ui");
  assert.equal(s.forks[0].entry, path.join(desktopDir, "fake-resources", "platform", "server.cjs"));
  ready(s, "http://127.0.0.1:8567/");
  assert.equal(s.windows[0].urls[0], "http://127.0.0.1:8567/");
});

test("packaged Windows startup creates and refreshes a desktop shortcut", async () => {
  const s = await launch({ packaged: true });
  assert.equal(s.shortcuts.length, 1);
  assert.equal(s.shortcuts[0].shortcutPath, path.join(desktopDir, "fake-desktop", "Coding Hub.lnk"));
  assert.equal(s.shortcuts[0].operation, "create");
  assert.equal(s.shortcuts[0].options.target, path.join(desktopDir, "fake-resources", "Coding Hub.exe"));
  assert.equal(s.shortcuts[0].options.cwd, path.join(desktopDir, "fake-resources"));
  const shortcutMenu = s.menu[0].submenu.find((item) => item.label === "创建/更新桌面快捷方式");
  assert.equal(shortcutMenu.enabled, true);
  shortcutMenu.click();
  assert.equal(s.shortcuts.length, 2);
  assert.match(s.messages[0].message, /Coding Hub\.lnk/);
});

test("development mode does not create a desktop shortcut", async () => {
  const s = await launch();
  assert.equal(s.shortcuts.length, 0);
  assert.equal(s.menu[0].submenu.find((item) => item.label === "创建/更新桌面快捷方式").enabled, false);
});


test("early child failure never loads another server on the same port", async () => {
  const s = await launch(); childOf(s).emit("exit", 1); await tick();
  assert.equal(s.windows[0].urls.length, 0);
  assert.match(s.dialogs[0].message, /启动失败/); assert.equal(s.quits, 1);
  assert.equal(s.timers.size, 0);
});

test("unexpected exit after readiness is visible", async () => {
  const s = await launch(); ready(s); childOf(s).emit("exit", 2);
  assert.match(s.dialogs[0].message, /意外退出/); assert.equal(s.quits, 1);
});

test("startup timeout displays error and shuts down only the owned child", async () => {
  const s = await launch(); timer(s, 90_000).fn();
  assert.match(s.dialogs[0].message, /90 秒/);
  assert.equal(childOf(s).messages[0].type, "shutdown"); assert.equal(s.quits, 0);
  childOf(s).emit("exit", 0); assert.equal(s.quits, 1);
});

test("closing while starting sends one shutdown and suppresses late readiness", async () => {
  const s = await launch(); const child = childOf(s);
  s.windows[0].emit("closed"); s.app.quit();
  assert.equal(child.messages.length, 1); assert.equal(child.messages[0].type, "shutdown");
  assert.equal(s.quits, 0); assert.equal(timer(s, 90_000), undefined);
  ready(s); child.emit("exit", 0);
  assert.equal(s.dialogs.length, 0); assert.equal(s.quits, 1); assert.equal(s.timers.size, 0);
});

test("shutdown is bounded when IPC or exit notification fails", async () => {
  for (const closedIPC of [false, true]) {
    const s = await launch({ closedIPC }); s.app.quit();
    if (closedIPC) assert.equal(childOf(s).kills, 1);
    timer(s, 8000).fn(); assert.ok(childOf(s).kills >= 1); assert.equal(s.quits, 1);
  }
});

test("new windows and navigation cannot run custom protocols or replace desktop with external content", async () => {
  const s = await launch(); const w = s.windows[0];
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "custom://launch", "invalid"]) {
    assert.equal(w.openHandler({ url }).action, "deny");
  }
  assert.equal(s.external.length, 0);
  w.openHandler({ url: "https://example.com/login" });
  assert.deepEqual(s.external, ["https://example.com/login"]);
  for (const name of ["will-navigate", "will-redirect"]) {
    let prevented = false;
    w.webContents.emit(name, { preventDefault() { prevented = true; } }, "https://example.com/");
    assert.equal(prevented, true);
    prevented = false;
    w.webContents.emit(name, { preventDefault() { prevented = true; } }, "http://127.0.0.1:8480/#accounts");
    assert.equal(prevented, false);
  }
});

test("desktop menus expose data/log folders and refresh only after readiness", async () => {
  const s = await launch();
  const appMenu = s.menu[0].submenu;
  await appMenu[1].click(); await appMenu[2].click();
  assert.equal(s.directories[0], s.forks[0].config.env.PLATFORM_DATA_DIR);
  assert.equal(s.directories[1], path.join(s.directories[0], "logs"));
  const refresh = s.menu[2].submenu[0]; refresh.click();
  assert.equal(s.windows[0].urls.length, 0);
  ready(s); refresh.click(); assert.equal(s.windows[0].urls.length, 2);
});

test("renderer failure and rejected page load are visible and stop the child", async () => {
  const s = await launch();
  s.windows[0].webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.match(s.dialogs[0].message, /crashed/); assert.equal(childOf(s).messages[0].type, "shutdown");
  const load = await launch({ loadFailure: true }); ready(load); await tick();
  assert.match(load.dialogs[0].message, /无法加载控制台/);
});

async function launchEntry() {
  const process = new EventEmitter(); process.env = {}; process.parentPort = new EventEmitter();
  const messages = []; const exits = []; let resolveStart; let closes = 0;
  process.parentPort.postMessage = (message) => messages.push(message);
  process.exit = (code) => exits.push(code);
  const server = { address: "http://127.0.0.1:8480", service: { logger: { info() {} } },
    async close() { closes++; } };
  const compiled = transformSync(fs.readFileSync(path.join(desktopDir, "server-entry.ts"), "utf8"),
    { loader: "ts", format: "cjs" }).code;
  vm.runInNewContext(compiled, {
    require() { return { startServer: () => new Promise((resolve) => { resolveStart = resolve; }) }; },
    process, console, URL,
  });
  return { process, messages, exits, server, resolve: () => resolveStart(server), closes: () => closes };
}

test("entry notifies its parent only after startServer resolves", async () => {
  const s = await launchEntry(); assert.equal(s.messages.length, 0);
  s.resolve(); await tick();
  assert.equal(s.messages[0].type, "ready"); assert.equal(s.messages[0].url, "http://127.0.0.1:8480/");
  s.process.parentPort.emit("message", { data: { type: "shutdown" } });
  s.process.parentPort.emit("message", { data: { type: "shutdown" } }); await tick();
  assert.equal(s.closes(), 1); assert.deepEqual(s.exits, [0]);
});

test("entry remembers shutdown requested during startup and never announces readiness", async () => {
  const s = await launchEntry(); s.process.parentPort.emit("message", { data: { type: "shutdown" } });
  s.resolve(); await tick();
  assert.equal(s.messages.length, 0); assert.equal(s.closes(), 1); assert.deepEqual(s.exits, [0]);
});

test("portable package includes loading page and has no active page script", () => {
  const packaging = fs.readFileSync(path.join(desktopDir, "../../scripts/build-desktop-zip.mjs"), "utf8");
  assert.match(packaging, /\["main.js", "loading.html", "package.json"\]/);
  const loading = fs.readFileSync(path.join(desktopDir, "loading.html"), "utf8");
  assert.match(loading, /Content-Security-Policy/); assert.doesNotMatch(loading, /<script/i);
});
