// Live smoke check for the 福利雷达 panel: serves the built UI, proxies /api to
// the running gateway on 8480, and verifies the panel renders real classified
// deals. Read-only: it never mutates platform state.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { chromium } from "playwright-core";

const token = readFileSync("data/admin-token.txt", "utf8").trim();
const dist = resolve("packages/ui/dist");
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    const upstream = await fetch(`http://127.0.0.1:8480${url.pathname}${url.search}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    response.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
    });
    response.end(body);
    return;
  }
  const path = resolve(dist, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
  if (!path.startsWith(resolve(dist) + sep) || !existsSync(path)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": types[extname(path)] || "application/octet-stream" });
  response.end(readFileSync(path));
});
await new Promise((resolve_) => server.listen(0, "127.0.0.1", resolve_));
const port = server.address().port;

const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean);
const executablePath = [
  process.env.CODING_HUB_BROWSER_EXECUTABLE,
  chromium.executablePath(),
  ...roots.flatMap((root) => [
    join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
    join(root, "Google", "Chrome", "Application", "chrome.exe"),
  ]),
].find((candidate) => candidate && existsSync(candidate));

const browser = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const requests = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/deals")) requests.push(request.url());
  });
  const responses = [];
  const failures = [];
  page.on("requestfailed", (request) => {
    if (request.url().includes("/api/deals")) failures.push(request.failure()?.errorText ?? "unknown");
  });
  page.on("response", async (response) => {
    if (response.url().includes("/api/deals")) {
      responses.push({ status: response.status(), url: response.url() });
    }
  });
  await page.goto(`http://127.0.0.1:${port}/#benefits`);
  // The hash already routes to 福利; clicking again is a no-op that can time out.
  await page.locator("nav").getByRole("button", { name: /^福利/ }).waitFor({ timeout: 20_000 });
  await page.getByRole("heading", { name: "福利雷达" }).waitFor({ timeout: 20_000 });
  // The payload is a few hundred KB; wait for the deals response, not a timer.
  await page.waitForResponse((response) => response.url().includes("/api/deals"), { timeout: 60_000 }).catch(() => null);
  await page.waitForTimeout(1200);

  const rowCount = await page.getByRole("row").count();
  const verdictBadges = await page.getByText(/真福利|非福利/).count();
  const obtainLabels = await page.locator("tbody tr td:nth-child(4)").allInnerTexts();
  const firstRow = await page.getByRole("row").nth(1).innerText();
  await page.screenshot({ path: "tmp/radar-panel.png", fullPage: false });

  console.log(JSON.stringify({
    rowCount,
    verdictBadges,
    obtainSample: [...new Set(obtainLabels.map((text) => text.trim()))],
    firstRow: firstRow.replace(/\n+/g, " | ").slice(0, 240),
    requests,
    responses,
    failures,
    errors,
  }, null, 2));
} finally {
  await browser.close();
  server.close();
}
