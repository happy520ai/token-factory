import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { WEB_LOGIN_VIEWPORT } from "./web-login-types.js";
import { WebLoginError } from "./web-login.js";
export function allowedLoginUrl(raw, hosts, socket = false) {
    try {
        const url = new URL(raw);
        return url.protocol === (socket ? "wss:" : "https:") && !url.username && !url.password
            && (!url.port || url.port === "443")
            && hosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
    }
    catch {
        return false;
    }
}
export function publicLoginAddress(address) {
    if (isIP(address) === 6)
        return /^[23][0-9a-f]{3}:/i.test(address) && !/^2001:db8:/i.test(address);
    if (isIP(address) !== 4)
        return false;
    const [a, b] = address.split(".").map(Number);
    return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 169 && b === 254)
        && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || b === 0 || b === 2))
        && !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && (b === 18 || b === 19 || b === 51))
        && !(a === 203 && b === 0);
}
function executable(env) {
    if (env.CODING_HUB_BROWSER_EXECUTABLE)
        return existsSync(env.CODING_HUB_BROWSER_EXECUTABLE) ? env.CODING_HUB_BROWSER_EXECUTABLE : undefined;
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((value) => Boolean(value));
    return [
        chromium.executablePath(),
        ...roots.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]),
        "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ].find((path) => existsSync(path));
}
export function createWebLoginBrowser(env = process.env) {
    let launching;
    let closing = false;
    const contexts = new Set();
    const dns = new Map();
    const availability = async () => ({
        available: !closing && Boolean(executable(env)),
        ...(!executable(env) ? { reason: "服务端未发现 Chromium、Chrome 或 Edge；请安装浏览器，或配置 CODING_HUB_BROWSER_EXECUTABLE 后重启平台" } : {}),
    });
    const publicHost = async (hostname) => {
        const cached = dns.get(hostname);
        if (cached && cached.until > Date.now())
            return cached.allowed;
        let timer;
        let allowed = false;
        try {
            const records = await Promise.race([
                lookup(hostname, { all: true, verbatim: true }),
                new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("DNS timeout")), 3000); timer.unref(); }),
            ]);
            allowed = records.length > 0 && records.every((record) => publicLoginAddress(record.address));
        }
        catch { /* An unresolved or private destination is denied, not exposed to the client. */ }
        finally {
            if (timer)
                clearTimeout(timer);
        }
        if (dns.size >= 128)
            dns.delete(dns.keys().next().value);
        dns.set(hostname, { allowed, until: Date.now() + (allowed ? 30_000 : 3000) });
        return allowed;
    };
    const getBrowser = async () => {
        if (closing)
            throw new WebLoginError("授权服务正在关闭", 503);
        if (!launching) {
            const path = executable(env);
            if (!path)
                throw new WebLoginError((await availability()).reason, 503);
            const pending = chromium.launch({
                executablePath: path, headless: true, chromiumSandbox: true, timeout: 20_000,
                args: ["--disable-background-networking", "--disable-sync", "--disable-extensions", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            });
            launching = pending;
            void pending.then((browser) => {
                browser.on("disconnected", () => { if (launching === pending)
                    launching = undefined; });
            }, () => { if (launching === pending)
                launching = undefined; });
        }
        try {
            const browser = await launching;
            if (closing) {
                await browser.close();
                throw new Error("closing");
            }
            return browser;
        }
        catch {
            throw new WebLoginError("服务端浏览器无法启动，请检查浏览器安装与运行权限", 503);
        }
    };
    return {
        available: availability,
        async open(options) {
            if (!allowedLoginUrl(options.url, options.navigationHosts))
                throw new WebLoginError("授权地址不在官方站点白名单内", 502);
            const browser = await getBrowser();
            const context = await browser.newContext({ viewport: { ...WEB_LOGIN_VIEWPORT }, acceptDownloads: false, serviceWorkers: "block", permissions: [] });
            contexts.add(context);
            let active;
            let closed = false;
            const close = async () => {
                if (closed)
                    return;
                closed = true;
                contexts.delete(context);
                await context.close().catch(() => undefined);
            };
            const page = () => {
                if (closed)
                    throw new WebLoginError("授权窗口已关闭", 410);
                if (!active || active.isClosed())
                    active = context.pages().filter((item) => !item.isClosed()).at(-1);
                if (!active)
                    throw new WebLoginError("授权窗口已关闭", 410);
                return active;
            };
            try {
                if (closing)
                    throw new Error("closing");
                context.setDefaultTimeout(5000);
                context.setDefaultNavigationTimeout(20_000);
                await context.route("**/*", async (route) => {
                    try {
                        const request = route.request();
                        let topLevel = request.isNavigationRequest();
                        try {
                            topLevel = topLevel && request.frame().parentFrame() === null;
                        }
                        catch { /* First popup navigation. */ }
                        const hosts = topLevel ? options.navigationHosts : options.resourceHosts;
                        const raw = request.url();
                        if (!allowedLoginUrl(raw, hosts) || !await publicHost(new URL(raw).hostname)) {
                            await route.abort("blockedbyclient");
                            return;
                        }
                        await route.continue();
                    }
                    catch {
                        await route.abort("blockedbyclient").catch(() => undefined);
                    }
                });
                await context.routeWebSocket("**/*", async (socket) => {
                    try {
                        const raw = socket.url();
                        if (allowedLoginUrl(raw, options.resourceHosts, true) && await publicHost(new URL(raw).hostname)) {
                            socket.connectToServer();
                            return;
                        }
                    }
                    catch { /* Reject sockets outside the same official resource boundary. */ }
                    await socket.close({ code: 1008, reason: "Destination not allowed" }).catch(() => undefined);
                });
                context.on("page", (opened) => {
                    active = opened;
                    opened.on("dialog", (dialog) => { void dialog.dismiss().catch(() => undefined); });
                    opened.on("download", (download) => { void download.cancel().catch(() => undefined); });
                    opened.on("framenavigated", (frame) => {
                        if (frame === opened.mainFrame() && frame.url() !== "about:blank" && !allowedLoginUrl(frame.url(), options.navigationHosts)) {
                            void opened.close().catch(() => undefined);
                        }
                    });
                });
                const initial = await context.newPage();
                await initial.goto(options.url, { waitUntil: "domcontentloaded" });
                return {
                    screenshot: () => page().screenshot({ type: "jpeg", quality: 70, timeout: 5000, animations: "disabled" }),
                    async input(input) {
                        const current = page();
                        switch (input.type) {
                            case "click":
                                await current.mouse.click(input.x, input.y);
                                break;
                            case "move":
                                await current.mouse.move(input.x, input.y);
                                break;
                            case "down":
                                await current.mouse.move(input.x, input.y);
                                await current.mouse.down();
                                break;
                            case "up":
                                await current.mouse.move(input.x, input.y);
                                await current.mouse.up();
                                break;
                            case "scroll":
                                await current.mouse.wheel(input.deltaX, input.deltaY);
                                break;
                            case "key":
                                await current.keyboard.press(input.key);
                                break;
                            case "text":
                                await current.keyboard.insertText(input.text);
                                break;
                        }
                    },
                    cookies: () => context.cookies(),
                    hostname: () => { const url = page().url(); return allowedLoginUrl(url, options.navigationHosts) ? new URL(url).hostname : ""; },
                    close,
                };
            }
            catch {
                await close();
                throw new WebLoginError("官方授权页面未能打开，请检查服务端网络后重试", 502);
            }
        },
        async close() {
            closing = true;
            await Promise.allSettled([...contexts].map((context) => context.close()));
            contexts.clear();
            const browser = await launching?.catch(() => undefined);
            await browser?.close().catch(() => undefined);
            dns.clear();
        },
    };
}
//# sourceMappingURL=web-login-browser.js.map