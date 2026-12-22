import type { DealFeedRow } from "@coding-hub/core";
import type { DealSource } from "./deal-sources.js";
import { fetchText } from "./net.js";
import { matchRegistryEntry } from "./provider-registry.js";

type FeedRow = Omit<DealFeedRow, "fetchedAt">;

/**
 * GitHub Markdown 表格类羊毛源。
 *
 * GitHub 上真正长期维护的羊毛聚合是 Markdown 表格（不是 JSON），这里给一个
 * 通用解析器 + 两个精选源：
 * - `freetoken`（AIPMAndy/FreeToken）：结构化表格 + 人工复核日期，含限时活动
 *   （例如七牛云每天 1 亿 Token、2026-11-30 截止）。
 * - `ai-welfare`（panxunying/ai-coding-welfare）：AI Coding 中转站/公益站聚合，
 *   注册送额度、每日签到，字段有「首日可得/每日/协议/模型」。
 *
 * `mnfst/awesome-free-llm-apis`（13.9k★）与 freellm status.json 高度重叠，暂不接。
 */

interface MarkdownTable {
  header: string[];
  rows: string[][];
}

/** 解析一段 Markdown 里的所有 GFM 表格（| 分隔，第二行是 |---|）。 */
export function parseMarkdownTables(text: string): MarkdownTable[] {
  const lines = text.split(/\r?\n/);
  const tables: MarkdownTable[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const next = lines[index + 1] ?? "";
    if (!line.trim().startsWith("|") || !/^\s*\|[\s:|-]+\|\s*$/.test(next)) {
      index += 1;
      continue;
    }
    const header = splitRow(line);
    index += 2;
    const rows: string[][] = [];
    while (index < lines.length) {
      const rowLine = lines[index] ?? "";
      if (!rowLine.trim().startsWith("|")) break;
      rows.push(splitRow(rowLine));
      index += 1;
    }
    if (header.length >= 2) tables.push({ header, rows });
  }
  return tables;
}

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** `[文本](url)` → 文本和链接；纯文本单元格 → 文本和空串。 */
function extractLink(cell: string): { text: string; url: string } {
  const match = /\[([^\]]+)\]\(([^)\s]+)[^)]*\)/.exec(cell);
  if (match) return { text: match[1]?.trim() ?? "", url: match[2]?.trim() ?? "" };
  return { text: cell.replace(/\*\*/g, "").trim(), url: "" };
}

const FREETOKEN_README_URL =
  process.env.FREETOKEN_README_URL ||
  "https://raw.githubusercontent.com/AIPMAndy/FreeToken/main/README.md";
const WELFARE_URL =
  process.env.AI_WELFARE_README_URL ||
  "https://raw.githubusercontent.com/panxunying/ai-coding-welfare/main/README.md";

/** 从一段文字里找未来的截止日期（2026-11-30 / 截至 2026-12-31）。 */
function findDeadline(text: string, now: number): string | null {
  const matches = [...text.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1] ?? "");
  for (const date of matches) {
    const parsed = Date.parse(`${date}T23:59:59+08:00`);
    if (Number.isFinite(parsed) && parsed > now) return date;
  }
  return null;
}

/** FreeToken：带复核日期的免费额度大全，含限时活动。 */
const freetokenSource: DealSource = {
  id: "freetoken",
  name: "FreeToken 额度大全",
  homepage: "https://github.com/AIPMAndy/FreeToken",
  async fetch() {
    const readme = await fetchText(FREETOKEN_README_URL);
    const start = readme.indexOf("FREETOKEN_TABLE_START");
    const end = readme.indexOf("FREETOKEN_TABLE_END");
    const section =
      start >= 0 && end > start
        ? readme.slice(start, end)
        : readme;
    const table = parseMarkdownTables(section)[0];
    if (!table) throw new Error("FreeToken README 里没有表格");
    const now = Date.now();
    return table.rows
      .map((row): FeedRow | null => {
        const platform = extractLink(row[0] ?? "");
        if (!platform.text) return null;
        const kindLabel = (row[1] ?? "").replace(/\*\*/g, "").trim();
        const policy = (row[2] ?? "").replace(/\*\*/g, "").trim();
        const source = extractLink(row[3] ?? "");
        const verified = (row[4] ?? "").trim();
        const title = kindLabel ? `${platform.text} · ${kindLabel}` : platform.text;
        return {
          id: `freetoken:${platform.text}`,
          source: "freetoken",
          sourceName: "FreeToken 额度大全",
          provider: platform.text,
          title,
          detail: policy + (verified ? `（${verified}）` : ""),
          url: platform.url,
          yuan: null,
          endsAt: findDeadline(policy, now),
          kind: "free",
          baseUrl: "",
          apiKeyUrl: source.url || platform.url,
          worth: null,
          code: "",
        };
      })
      .filter((row): row is FeedRow => Boolean(row));
  },
};

/** AI Coding 福利站：中转站/公益站注册送额度 + 每日签到。 */
const aiWelfareSource: DealSource = {
  id: "ai-welfare",
  name: "AI Coding 福利站",
  homepage: "https://github.com/panxunying/ai-coding-welfare",
  async fetch() {
    const readme = await fetchText(WELFARE_URL);
    const table = parseMarkdownTables(readme).find((t) => t.header.includes("站点") && t.header.includes("首日可得"));
    if (!table) throw new Error("ai-coding-welfare README 里没有站点表格");
    return table.rows
      .map((row): FeedRow | null => {
        const name = (row[0] ?? "").replace(/\*\*/g, "").trim();
        if (!name || name === "站点") return null;
        const status = (row[1] ?? "").replace(/\*\*/g, "").trim();
        const firstDay = (row[2] ?? "").replace(/\*\*/g, "").trim();
        const grant = (row[3] ?? "").replace(/\*\*/g, "").trim();
        const daily = (row[4] ?? "").replace(/\*\*/g, "").trim();
        const protocol = (row[5] ?? "").replace(/\*\*/g, "").trim();
        const register = extractLink(row[7] ?? "");
        const note = (row[9] ?? "").replace(/\*\*/g, "").trim();
        const registry = matchRegistryEntry(name);
        return {
          id: `ai-welfare:${name}`,
          source: "ai-welfare",
          sourceName: "AI Coding 福利站",
          provider: name,
          title: `${name}${firstDay ? ` · 首日 ${firstDay}` : ""}${daily ? ` · 每日 ${daily}` : ""}`,
          detail: [grant ? `额度构成：${grant}` : "", protocol ? `协议：${protocol}` : "", note ? `备注：${note}` : ""]
            .filter(Boolean)
            .join("；"),
          url: register.url,
          yuan: null,
          endsAt: null,
          kind: "free",
          baseUrl: registry?.baseUrl ?? "",
          apiKeyUrl: registry?.apiKeyUrl ?? "",
          worth: null,
          code: "",
        };
      })
      .filter((row): row is FeedRow => Boolean(row));
  },
};

export const MARKDOWN_SOURCES: DealSource[] = [freetokenSource, aiWelfareSource];
