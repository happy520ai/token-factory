import type { DealSource } from "./deal-sources.js";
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
export declare function parseMarkdownTables(text: string): MarkdownTable[];
export declare const MARKDOWN_SOURCES: DealSource[];
export {};
