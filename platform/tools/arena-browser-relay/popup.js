"use strict";

const elements = {
  platformKey: document.getElementById("platformKey"),
  connectBtn: document.getElementById("connectBtn"),
  connectionState: document.getElementById("connectionState"),
  tabSelect: document.getElementById("tabSelect"),
  refreshTabsBtn: document.getElementById("refreshTabsBtn"),
  claimBtn: document.getElementById("claimBtn"),
  openArenaBtn: document.getElementById("openArenaBtn"),
  jobState: document.getElementById("jobState"),
  disconnectBtn: document.getElementById("disconnectBtn"),
  errorBox: document.getElementById("errorBox"),
};

let connected = false;
let busy = false;

function isArenaUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.origin === "https://arena.ai"
      && url.protocol === "https:"
      && url.hostname === "arena.ai"
      && url.port === ""
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

function showError(message) {
  elements.errorBox.textContent = message;
  elements.errorBox.hidden = false;
}

function clearError() {
  elements.errorBox.textContent = "";
  elements.errorBox.hidden = true;
}

function formatExpiry(expiresAt) {
  if (!Number.isFinite(expiresAt)) return "";
  try {
    return new Date(expiresAt).toLocaleString();
  } catch {
    return "";
  }
}

function setBusy(value) {
  busy = value;
  elements.platformKey.disabled = value || connected;
  elements.connectBtn.disabled = value || connected;
  elements.refreshTabsBtn.disabled = value;
  elements.disconnectBtn.disabled = value;
  updateClaimState();
}

function updateClaimState() {
  const hasTab = Boolean(elements.tabSelect.value);
  elements.claimBtn.disabled = busy || !connected || !hasTab;
}

function applyStatus(status) {
  connected = Boolean(status && status.connected);
  elements.platformKey.disabled = connected;
  elements.connectBtn.disabled = connected;
  if (connected) {
    const expiry = formatExpiry(status.expiresAt);
    elements.connectionState.textContent = expiry
      ? `已连接本机中继，凭据到期：${expiry}`
      : "已连接本机中继";
    elements.jobState.textContent = status.job
      ? (status.job.confirmed ? "任务已确认，等待网页手动发送" : "任务已送达 Arena 页面，等待页面内确认")
      : "未接收任务";
  } else {
    elements.connectionState.textContent = "未连接";
    elements.jobState.textContent = "未接收任务";
  }
  updateClaimState();
}

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response || response.ok !== true) {
    const error = response && response.error ? response.error : null;
    const detail = error && typeof error.message === "string" ? error.message : "操作失败";
    const code = error && typeof error.code === "string" ? `（${error.code}）` : "";
    throw new Error(`${detail}${code}`);
  }
  return response;
}

async function refreshState() {
  try {
    const response = await send({ type: "relay:state" });
    applyStatus(response.status);
    clearError();
  } catch (error) {
    applyStatus(null);
    showError(error && error.message ? error.message : "无法读取中继状态");
  }
}

async function refreshTabs() {
  const previous = elements.tabSelect.value;
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "请选择已打开的 Arena 标签页";

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: "https://arena.ai/*" });
  } catch {
    tabs = [];
  }

  const arenaTabs = tabs.filter((tab) => Number.isSafeInteger(tab.id) && isArenaUrl(tab.url));
  elements.tabSelect.replaceChildren(placeholder);
  for (const tab of arenaTabs) {
    const option = document.createElement("option");
    option.value = String(tab.id);
    const path = (() => {
      try {
        return new URL(tab.url).pathname;
      } catch {
        return "";
      }
    })();
    const title = typeof tab.title === "string" && tab.title.trim()
      ? tab.title.trim()
      : "Arena";
    option.textContent = `${title} — ${path || "/"}`;
    elements.tabSelect.appendChild(option);
  }
  if (previous && arenaTabs.some((tab) => String(tab.id) === previous)) {
    elements.tabSelect.value = previous;
  } else {
    elements.tabSelect.value = "";
  }
  updateClaimState();
}

async function connect() {
  if (busy || connected) return;
  clearError();
  const key = elements.platformKey.value;
  elements.platformKey.value = "";
  if (!key.trim()) {
    showError("请输入平台 Key");
    return;
  }
  setBusy(true);
  try {
    const response = await send({ type: "relay:connect", platformKey: key });
    applyStatus(response.status);
    elements.jobState.textContent = "已连接，请选择 Arena 标签页并手动接收任务";
  } catch (error) {
    applyStatus(null);
    showError(error && error.message ? error.message : "连接失败");
  } finally {
    setBusy(false);
  }
}

async function claim() {
  if (busy || !connected) return;
  clearError();
  const tabId = Number(elements.tabSelect.value);
  if (!Number.isSafeInteger(tabId) || tabId < 1) {
    showError("请选择一个已打开的 Arena 标签页");
    return;
  }
  setBusy(true);
  try {
    const response = await send({ type: "relay:claim", tabId });
    if (response.job === null) {
      elements.jobState.textContent = "当前没有待处理任务（点击接收不会自动轮询）";
    } else {
      elements.jobState.textContent = "任务已送达所选 Arena 页面，请核对页面内浮层后手动确认";
    }
  } catch (error) {
    showError(error && error.message ? error.message : "接收任务失败");
  } finally {
    setBusy(false);
  }
}

async function disconnect() {
  if (busy) return;
  clearError();
  setBusy(true);
  try {
    const response = await send({ type: "relay:disconnect" });
    applyStatus(null);
    if (response.warning) {
      showError(`已在本地断开，但网关未确认断开（${response.warning}）。页面等待将自然超时。`);
    } else {
      elements.jobState.textContent = "已断开";
    }
  } catch (error) {
    showError(error && error.message ? error.message : "断开失败");
  } finally {
    setBusy(false);
  }
}

async function openArena() {
  clearError();
  try {
    await chrome.tabs.create({ url: "https://arena.ai/code" });
  } catch {
    showError("无法打开 Arena 标签页");
  }
}

elements.connectBtn.addEventListener("click", () => void connect());
elements.claimBtn.addEventListener("click", () => void claim());
elements.disconnectBtn.addEventListener("click", () => void disconnect());
elements.openArenaBtn.addEventListener("click", () => void openArena());
elements.refreshTabsBtn.addEventListener("click", () => void refreshTabs());
elements.tabSelect.addEventListener("change", updateClaimState);

async function init() {
  clearError();
  await Promise.all([refreshState(), refreshTabs()]);
}

void init();
