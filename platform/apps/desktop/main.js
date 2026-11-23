// Electron shell: starts the bundled Coding Hub server in a utility process,
// waits until it is healthy, then shows the control-plane window.
const { app, BrowserWindow, utilityProcess } = require("electron");
const path = require("node:path");
const fs = require("node:fs");

app.setName("Coding Hub");

const HOST = "127.0.0.1";
const PORT = Number(process.env.PLATFORM_PORT ?? 8480);
const URL = `http://${HOST}:${PORT}/`;

let serverProcess = null;
let mainWindow = null;
let shuttingDown = false;

function platformRoot() {
  if (app.isPackaged) return process.env.PLATFORM_ROOT || path.join(process.resourcesPath, "platform");
  return process.env.PLATFORM_ROOT || path.resolve(__dirname, "../..");
}

function uiDir(root) {
  if (process.env.PLATFORM_UI_DIR) return process.env.PLATFORM_UI_DIR;
  const packaged = path.join(root, "ui");
  if (fs.existsSync(path.join(packaged, "index.html"))) return packaged;
  return path.join(root, "packages", "ui", "dist");
}

function serverEntry() {
  if (app.isPackaged) return path.join(process.resourcesPath, "platform", "server.cjs");
  return path.join(__dirname, "dist", "server.cjs");
}

function serverEnv() {
  const root = platformRoot();
  const dataDir = process.env.PLATFORM_DATA_DIR || path.join(app.getPath("userData"), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    ...process.env,
    PLATFORM_ROOT: root,
    PLATFORM_DATA_DIR: dataDir,
    PLATFORM_ENGINES_DIR: process.env.PLATFORM_ENGINES_DIR || path.join(root, "engines"),
    PLATFORM_UI_DIR: uiDir(root),
    PLATFORM_HOST: HOST,
    PLATFORM_PORT: String(PORT),
  };
}

async function waitForServer(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverProcess && serverProcess.killed) throw new Error("server process exited early");
    try {
      const response = await fetch(`http://${HOST}:${PORT}/api/healthz`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`control plane did not become healthy within ${timeoutMs}ms`);
}

function startServer() {
  const entry = serverEntry();
  if (!fs.existsSync(entry)) {
    throw new Error(`missing server bundle: ${entry}. Run npm run build:server first.`);
  }
  serverProcess = utilityProcess.fork(entry, [], {
    env: serverEnv(),
    stdio: "inherit",
  });
  serverProcess.once("exit", (code) => {
    serverProcess = null;
    console.error(`Coding Hub server exited with code ${code}`);
    app.quit();
  });
  return serverProcess;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 560,
    title: "Coding Hub",
    backgroundColor: "#0b0c10",
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  mainWindow.setMenuBarVisibility(false);
  void mainWindow.loadURL(URL);
  mainWindow.on("closed", () => {
    mainWindow = null;
    app.quit();
  });
}

app.whenReady().then(async () => {
  startServer();
  await waitForServer();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((error) => {
  console.error(error);
  app.quit();
});

function stopServerAndQuit() {
  if (!serverProcess) {
    app.quit();
    return;
  }
  const child = serverProcess;
  serverProcess = null;
  const timer = setTimeout(() => {
    child.kill();
    app.quit();
  }, 8000);
  child.once("exit", () => {
    clearTimeout(timer);
    app.quit();
  });
  child.postMessage({ type: "shutdown" });
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (!serverProcess || shuttingDown) return;
  shuttingDown = true;
  event.preventDefault();
  stopServerAndQuit();
});
