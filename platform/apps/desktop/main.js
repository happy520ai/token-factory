// Desktop owns exactly one control-plane child. Readiness comes from that
// child's IPC channel, never from a health check against a possibly occupied port.
const { app, BrowserWindow, utilityProcess, dialog, Menu, shell } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");

app.setName("Coding Hub");
const HOST = "127.0.0.1";
let PORT = Number(process.env.PLATFORM_PORT ?? 8480);
let SERVER_URL = `http://${HOST}:${PORT}/`;
const enginePorts = {
  magpieGateway: Number(process.env.MAGPIE_GATEWAY_PORT ?? 3425),
  magpieWeb: Number(process.env.MAGPIE_WEB_PORT ?? 3430),
  agent2api: Number(process.env.AGENT2API_PORT ?? 3065),
};
let serverProcess = null;
let mainWindow = null;
let shuttingDown = false;
let quitAllowed = false;
let ready = false;
let startupTimer = null;
let shutdownTimer = null;
let dataDir = null;
let sharedWebMode = false;
let failed = false;

function platformRoot() {
  return process.env.PLATFORM_ROOT || (app.isPackaged
    ? path.join(process.resourcesPath, "platform") : path.resolve(__dirname, "../.."));
}

function portAvailable(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, HOST, () => probe.close(() => resolve(true)));
  });
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, HOST, () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function chooseRuntimePort(current, envName, label) {
  // An explicit port is an operator decision. Keep its strict failure behavior.
  if (process.env[envName]?.trim() || !app.isPackaged) return current;
  if (await portAvailable(current)) return current;
  const replacement = await findFreePort();
  console.warn(`[desktop] ${label} port ${current} is occupied; using ${replacement}`);
  return replacement;
}

async function selectRuntimePorts() {
  if (sharedWebMode) {
    SERVER_URL = `http://${HOST}:${PORT}/`;
    return;
  }
  PORT = await chooseRuntimePort(PORT, "PLATFORM_PORT", "control plane");
  enginePorts.magpieGateway = await chooseRuntimePort(enginePorts.magpieGateway, "MAGPIE_GATEWAY_PORT", "Magpie gateway");
  enginePorts.magpieWeb = await chooseRuntimePort(enginePorts.magpieWeb, "MAGPIE_WEB_PORT", "Magpie web");
  enginePorts.agent2api = await chooseRuntimePort(enginePorts.agent2api, "AGENT2API_PORT", "Agent2API");
  SERVER_URL = `http://${HOST}:${PORT}/`;
}

function desktopHealthUrl(port) {
  return `http://${HOST}:${port}/api/healthz`;
}

async function existingControlPlane(port) {
  try {
    const options = { signal: AbortSignal.timeout(700) };
    const health = await fetch(desktopHealthUrl(port), options);
    const healthBody = health.ok ? await health.json() : null;
    if (healthBody?.ok !== true) return false;
    const session = await fetch(`http://${HOST}:${port}/api/session`, options);
    if (!session.ok) return false;
    const value = await session.json();
    if (typeof value?.authenticated !== "boolean"
      || (value.authenticated && !Array.isArray(value.engines))) return false;
    const status = await fetch(`http://${HOST}:${port}/api/status`, options);
    if (status.status !== 401) return false;
    return (await status.json())?.error === "unauthorized";
  } catch {
    return false;
  }
}

async function selectSharedWebBackend() {
  // Development keeps its normal source-server path; packaged desktop defaults
  // to the already-running Web service to avoid a second database/engine fleet.
  if (!app.isPackaged || process.env.PLATFORM_DATA_DIR?.trim() || process.env.PLATFORM_PORT?.trim()) return false;
  if (!(await existingControlPlane(PORT))) return false;
  SERVER_URL = `http://${HOST}:${PORT}/`;
  sharedWebMode = true;
  dataDir = null;
  console.info(`[desktop] attaching to existing control plane ${SERVER_URL}; not starting another server or engine set`);
  return true;
}

function serverEnv() {
  const root = platformRoot();
  if (!sharedWebMode) {
    dataDir = path.resolve(process.env.PLATFORM_DATA_DIR || path.join(app.getPath("userData"), "data"));
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const packagedUI = path.join(root, "ui");
  const ui = process.env.PLATFORM_UI_DIR || (fs.existsSync(path.join(packagedUI, "index.html"))
    ? packagedUI : path.join(root, "packages", "ui", "dist"));
  if (!fs.existsSync(path.join(ui, "index.html"))) {
    throw new Error("缺少控制台页面，请先运行 npm run build:ui 或重新解压完整桌面包。");
  }
  return {
    ...process.env,
    PLATFORM_ROOT: root,
    PLATFORM_DATA_DIR: dataDir,
    PLATFORM_ENGINES_DIR: process.env.PLATFORM_ENGINES_DIR || path.join(root, "engines"),
    PLATFORM_UI_DIR: ui,
    PLATFORM_HOST: HOST,
    PLATFORM_PORT: String(PORT),
    MAGPIE_GATEWAY_PORT: String(enginePorts.magpieGateway),
    MAGPIE_WEB_PORT: String(enginePorts.magpieWeb),
    AGENT2API_PORT: String(enginePorts.agent2api),
    // 桌面形态默认开启手机扫码登录：它就是「没装 Token 也能进控制台」的入口。
    // 局域网监听只在用户点了「生成二维码」后才惰性打开，二维码过期即关闭。
    PLATFORM_PAIRING: process.env.PLATFORM_PAIRING || "1",
  };
}

function clearStartupTimer() {
  clearTimeout(startupTimer);
  startupTimer = null;
}

function fail(message) {
  if (failed || shuttingDown) return;
  failed = true;
  clearStartupTimer();
  dialog.showErrorBox("Coding Hub 无法继续运行", `${message}\n\n控制面地址：${SERVER_URL}\n数据目录：${dataDir || app.getPath("userData")}\n请检查端口是否被占用，以及数据目录下的 logs。不会自动连接或停止其他已运行的服务。`);
  app.quit();
}

function focusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function openExternal(url) {
  try {
    const parsed = new URL(url);
    if (!["https:", "http:"].includes(parsed.protocol)) return;
    void shell.openExternal(parsed.href).catch(() => {
      dialog.showErrorBox("无法打开链接", "请检查系统默认浏览器设置。");
    });
  } catch { /* Ignore malformed or unsupported links. */ }
}

function internalURL(url) {
  try { return new URL(url).origin === new URL(SERVER_URL).origin; } catch { return false; }
}

function ensureDesktopShortcut() {
  if (!app.isPackaged || process.platform !== "win32") return null;
  const shortcutPath = path.join(app.getPath("desktop"), "Coding Hub.lnk");
  const target = process.execPath;
  const written = shell.writeShortcutLink(shortcutPath, "create", {
    target,
    cwd: path.dirname(target),
    args: [],
    description: "Coding Hub 本地 AI 控制台",
    icon: target,
    iconIndex: 0,
  });
  if (!written) throw new Error(`无法创建桌面快捷方式：${shortcutPath}`);
  return shortcutPath;
}

function installMenu() {
  const openDirectory = async (directory) => {
    try {
      fs.mkdirSync(directory, { recursive: true });
      const error = await shell.openPath(directory);
      if (error) dialog.showErrorBox("无法打开目录", error);
    } catch (error) { dialog.showErrorBox("无法打开目录", String(error.message || error)); }
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "应用", submenu: [
      { label: "在浏览器中打开", click: () => { if (ready) openExternal(SERVER_URL); } },
      ...(sharedWebMode ? [{ label: "在浏览器打开 Web 版", click: () => openExternal(SERVER_URL) }] : [
        { label: "打开数据目录 / 管理员 Token", click: () => { void openDirectory(dataDir); } },
        { label: "打开日志目录", click: () => { void openDirectory(path.join(dataDir, "logs")); } },
      ]),
      { label: "创建/更新桌面快捷方式", enabled: app.isPackaged && process.platform === "win32", click: () => {
        try {
          const shortcutPath = ensureDesktopShortcut();
          if (shortcutPath) dialog.showMessageBox({ type: "info", title: "快捷方式已就绪", message: `已放到桌面：${shortcutPath}` });
        } catch (error) { dialog.showErrorBox("无法创建桌面快捷方式", String(error.message || error)); }
      } },
      { type: "separator" },
      { label: "退出 Coding Hub", accelerator: "CmdOrCtrl+Q", click: () => app.quit() },
    ] },
    { label: "编辑", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" },
      { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: "视图", submenu: [
      { label: "刷新控制台", accelerator: "CmdOrCtrl+R", click: () => {
        if (ready && mainWindow) void mainWindow.loadURL(SERVER_URL).catch((error) => fail(error.message));
      } },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" }, { role: "toggleDevTools" },
    ] },
  ]));
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320, height: 860, minWidth: 900, minHeight: 560,
    title: "Coding Hub", backgroundColor: "#101827", show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.once("ready-to-show", focusWindow);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (internalURL(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  mainWindow.webContents.on("will-redirect", (event, url) => {
    if (internalURL(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    fail(`控制台页面意外停止（${details.reason}），请重新打开 Coding Hub。`);
  });
  mainWindow.on("closed", () => { mainWindow = null; app.quit(); });
  await mainWindow.loadFile(path.join(__dirname, "loading.html"));
}

function startOwnedServer() {
  const entry = app.isPackaged ? path.join(process.resourcesPath, "platform", "server.cjs")
    : path.join(__dirname, "dist", "server.cjs");
  if (!fs.existsSync(entry)) throw new Error("缺少服务端文件，请先运行 npm run build:server 或重新解压完整桌面包。");
  const env = serverEnv();
  installMenu();
  const child = utilityProcess.fork(entry, [], { env, stdio: "inherit" });
  serverProcess = child;
  startupTimer = setTimeout(() => fail("服务启动超过 90 秒，请检查引擎和日志后重试。"), 90_000);
  child.on("message", (message) => {
    if (shuttingDown || failed || child !== serverProcess || ready) return;
    if (message?.type !== "ready" || message.url !== SERVER_URL) return;
    clearStartupTimer();
    ready = true;
    if (mainWindow) void mainWindow.loadURL(SERVER_URL).catch((error) => fail(`无法加载控制台：${error.message}`));
  });
  child.once("exit", (code) => {
    clearStartupTimer();
    clearTimeout(shutdownTimer);
    if (serverProcess === child) serverProcess = null;
    if (shuttingDown) { quitAllowed = true; app.quit(); }
    else fail(`控制面进程${ready ? "意外退出" : "启动失败"}（退出码 ${code}）。`);
  });
}

function startServer() {
  if (!sharedWebMode) {
    startOwnedServer();
    return;
  }
  installMenu();
  ready = true;
  if (mainWindow) void mainWindow.loadURL(`${SERVER_URL}?desktop=1`).catch((error) => fail(`无法加载 Web 控制面：${error.message}`));
}

function stopServerAndQuit(event) {
  if (quitAllowed || !serverProcess) return;
  event.preventDefault();
  if (shuttingDown) return;
  shuttingDown = true;
  clearStartupTimer();
  const child = serverProcess;
  shutdownTimer = setTimeout(() => {
    child.kill();
    // Do not let a missing exit notification leave an invisible app running.
    quitAllowed = true;
    app.quit();
  }, 8000);
  try { child.postMessage({ type: "shutdown" }); } catch {
    child.kill(); // Keep the bounded fallback if the IPC channel already closed.
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", focusWindow);
  app.on("before-quit", stopServerAndQuit);
  app.on("window-all-closed", () => app.quit());
  app.on("activate", focusWindow);
  app.whenReady().then(async () => {
    const usingSharedWeb = await selectSharedWebBackend();
    if (!usingSharedWeb) await selectRuntimePorts();
    if (![PORT, enginePorts.magpieGateway, enginePorts.magpieWeb, enginePorts.agent2api].every((value) => Number.isInteger(value) && value > 0 && value <= 65535)) {
      throw new Error("PLATFORM_PORT、MAGPIE_GATEWAY_PORT、MAGPIE_WEB_PORT、AGENT2API_PORT 必须是 1–65535 之间的整数。");
    }
    if (app.isPackaged && process.platform === "win32") {
      try { console.info(`[desktop] shortcut ${ensureDesktopShortcut()}`); }
      catch (error) { console.warn(`[desktop] shortcut unavailable: ${error.message || error}`); }
    }
    await createWindow();
    if (!shuttingDown && mainWindow) startServer();
  }).catch((error) => fail(error.message || String(error)));
}
