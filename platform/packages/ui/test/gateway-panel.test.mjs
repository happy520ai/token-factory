// GatewayPanel 交互升级测试：纯 ESM、node --test 可跑、无网络请求。
// 组件是 TSX，测试先用 esbuild 把 src/GatewayPanel.tsx 打包成临时 ESM 再动态导入，
// 断言导出的纯函数（分页 / 筛选 / 来源选项 / 地址 / 滚动参数），并对源文件做
// 结构 guard（hash 不变、无截断、类名、aria-label、无 console）。不渲染 DOM、不打端口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "../../../node_modules/esbuild/lib/main.js";

const here = dirname(fileURLToPath(import.meta.url));
const sourcePath = join(here, "..", "src", "GatewayPanel.tsx");
const source = readFileSync(sourcePath, "utf8");

// esbuild 同步打包（纯函数不依赖 DOM），产物落在系统临时目录，测完即删。
const tmp = mkdtempSync(join(tmpdir(), "gateway-panel-"));
const outfile = join(tmp, "gateway-panel.mjs");
esbuild.buildSync({
  entryPoints: [sourcePath],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  logLevel: "silent",
});
const panel = await import(pathToFileURL(outfile).href);
rmSync(tmp, { recursive: true, force: true });

const {
  CATALOG_PAGE_SIZE,
  catalogKey,
  matchesCatalogSearch,
  matchesCatalogEngine,
  filterCatalogModels,
  catalogEngineOptions,
  clampCatalogPage,
  paginateCatalog,
  gatewayApiAddress,
  sectionScrollOptions,
} = panel;

const model = (overrides = {}) => ({
  id: "pool/gpt-5",
  name: "GPT-5",
  ownedBy: "WorkBuddy",
  kind: "chat",
  ...overrides,
});

const status = { config: { host: "0.0.0.0", port: 8787 } };

test("catalogKey 去掉前缀与符号并归一化大小写", () => {
  assert.equal(catalogKey("pool/GPT-5"), "gpt5");
  assert.equal(catalogKey("magpie/claude-4-opus"), "claude4opus");
  assert.equal(catalogKey("plain-model_id"), "plainmodelid");
});

test("搜索同时命中模型 ID 与名称，空搜索全命中", () => {
  assert.equal(matchesCatalogSearch(model(), "gpt"), true);
  assert.equal(matchesCatalogSearch(model({ id: "pool/x", name: undefined }), "gpt-5"), false);
  assert.equal(matchesCatalogSearch(model({ id: "pool/x", name: "GPT-5" }), "gpt-5"), true);
  assert.equal(matchesCatalogSearch(model(), ""), true);
  assert.equal(matchesCatalogSearch(model(), "   "), true);
});

test("模型来源筛选按 ownedBy 匹配，trim 与大小写一致", () => {
  assert.equal(matchesCatalogEngine(model({ ownedBy: "WorkBuddy" }), "workbuddy"), true);
  assert.equal(matchesCatalogEngine(model({ ownedBy: " WorkBuddy " }), "workbuddy"), true);
  assert.equal(matchesCatalogEngine(model({ ownedBy: "Trae" }), "workbuddy"), false);
  assert.equal(matchesCatalogEngine(model(), ""), true);
  assert.equal(matchesCatalogEngine(model({ ownedBy: undefined }), "trae"), false);
});

test("filterCatalogModels 组合搜索与来源筛选", () => {
  const rows = [
    model({ id: "pool/a", name: "Alpha", ownedBy: "WorkBuddy" }),
    model({ id: "pool/b", name: "Beta", ownedBy: "Trae" }),
    model({ id: "magpie/c", name: "Gamma", ownedBy: "Trae" }),
  ];
  assert.deepEqual(filterCatalogModels(rows, "", "").map((m) => m.id), ["pool/a", "pool/b", "magpie/c"]);
  assert.deepEqual(filterCatalogModels(rows, "beta", "").map((m) => m.id), ["pool/b"]);
  assert.deepEqual(filterCatalogModels(rows, "", "trae").map((m) => m.id), ["pool/b", "magpie/c"]);
  assert.deepEqual(filterCatalogModels(rows, "gamma", "workbuddy"), []);
});

test("catalogEngineOptions trim、大小写不敏感去重、忽略空来源并排序", () => {
  const rows = [
    model({ ownedBy: " WorkBuddy " }),
    model({ ownedBy: "workbuddy" }),
    model({ ownedBy: "Trae" }),
    model({ ownedBy: undefined }),
    model({ ownedBy: "  " }),
  ];
  assert.deepEqual(catalogEngineOptions(rows), ["Trae", "WorkBuddy"]);
});

test("clampCatalogPage 防御 NaN / 负数 / 无穷 / 非正页大小，数据收缩时钳制", () => {
  assert.equal(clampCatalogPage(5, 0), 1);
  assert.equal(clampCatalogPage(1, 120), 1);
  assert.equal(clampCatalogPage(3, 120), 3);
  assert.equal(clampCatalogPage(5, 120), 3);
  assert.equal(clampCatalogPage(2, 50), 1);
  assert.equal(clampCatalogPage(NaN, 100), 1);
  assert.equal(clampCatalogPage(Infinity, 100), 1); // 无穷页码防御为第 1 页
  assert.equal(clampCatalogPage(-3, 100), 1);
  assert.equal(clampCatalogPage(2, 120, 0), 2); // 页大小 0 退回默认 50 → 3 页内合法
  assert.equal(clampCatalogPage(2, 120, -5), 2);
  assert.equal(clampCatalogPage(2, 120, NaN), 2);
  assert.equal(clampCatalogPage(2, 120, 10), 2); // 合法自定义页大小：12 页
});

test("paginateCatalog 每页 50 条，返回切片与页码范围", () => {
  const rows = Array.from({ length: 120 }, (_, i) => model({ id: `pool/m${i}` }));
  const first = paginateCatalog(rows, 1);
  assert.equal(first.rows.length, 50);
  assert.equal(first.start, 0);
  assert.equal(first.end, 50);
  assert.equal(first.totalPages, 3);
  const third = paginateCatalog(rows, 3);
  assert.equal(third.rows.length, 20);
  assert.equal(third.start, 100);
  assert.equal(third.end, 120);
  assert.equal(paginateCatalog(rows, 9).page, 3);
  const empty = paginateCatalog([], 2);
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.page, 1);
  assert.equal(empty.totalPages, 1);
  assert.equal(empty.start, 0);
  assert.equal(empty.end, 0);
});

test("分页覆盖到第 301 条：目录不再被 slice(0,300) 截断", () => {
  const rows = Array.from({ length: 301 }, (_, i) => model({ id: `pool/m${String(i).padStart(3, "0")}` }));
  assert.equal(rows.length, 301);
  const totalPages = Math.ceil(301 / CATALOG_PAGE_SIZE);
  assert.equal(totalPages, 7);
  const seen = new Set();
  for (let p = 1; p <= totalPages; p += 1) {
    const slice = paginateCatalog(rows, p);
    assert.ok(slice.rows.length > 0, `第 ${p} 页应有数据`);
    for (const item of slice.rows) seen.add(item.id);
  }
  assert.equal(seen.size, 301);
  const last = paginateCatalog(rows, 7);
  assert.equal(last.rows.length, 1);
  assert.equal(last.rows[0].id, "pool/m300");
  assert.equal(last.start, 300);
  assert.equal(last.end, 301);
});

test("CATALOG_PAGE_SIZE 为 50（不再 slice(0,300) 截断）", () => {
  assert.equal(CATALOG_PAGE_SIZE, 50);
});

test("gatewayApiAddress 优先浏览器 origin，空 origin 退回配置", () => {
  assert.equal(gatewayApiAddress(status, "http://localhost:5173"), "http://localhost:5173/gw/v1");
  assert.equal(gatewayApiAddress(status, "https://gw.example.com/"), "https://gw.example.com/gw/v1");
  assert.equal(gatewayApiAddress(status, ""), "http://0.0.0.0:8787/gw/v1");
  assert.equal(gatewayApiAddress(status, null), "http://0.0.0.0:8787/gw/v1");
  assert.equal(gatewayApiAddress(status, undefined), "http://0.0.0.0:8787/gw/v1");
  assert.equal(gatewayApiAddress(status), "http://0.0.0.0:8787/gw/v1");
});

test("sectionScrollOptions 尊重减少动态效果设置", () => {
  assert.deepEqual(sectionScrollOptions(true), { behavior: "auto", block: "start" });
  assert.deepEqual(sectionScrollOptions(false), { behavior: "smooth", block: "start" });
});

test("结构 guard：导航不改 hash（避免被 App hash 路由解析成 overview）", () => {
  assert.doesNotMatch(source, /href="#gateway-/);
  assert.doesNotMatch(source, /location\.hash/);
  assert.match(source, /scrollIntoView/);
  assert.match(source, /prefers-reduced-motion/);
});

test("结构 guard：目录无 300 截断、容器带 model-grid、复制按钮有明确 aria-label", () => {
  assert.doesNotMatch(source, /slice\(0,\s*300\)/);
  assert.match(source, /className="model-grid gateway-model-grid"/);
  assert.match(source, /aria-label=\{`复制模型 ID：/);
  assert.match(source, /aria-label="复制新 Token"/);
  assert.match(source, /aria-label="复制网关 API 地址"/);
});

test("结构 guard：表单可见 label、删除前 window.confirm、无 token 进日志", () => {
  assert.match(source, /<span className="field-label">/);
  assert.doesNotMatch(source, /sr-only/);
  assert.ok(source.includes("window.confirm"), "Token 与路由删除都应先确认");
  assert.doesNotMatch(source, /console\.(log|info|debug|warn|error)/);
  assert.match(source, /模型来源/);
  assert.doesNotMatch(source, /引擎\/来源/);
});
