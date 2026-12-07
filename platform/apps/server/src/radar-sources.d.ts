import type { DealFeedRow } from "@coding-hub/core";
import type { DealSource } from "./deal-sources.js";
export interface RadarFeedRow extends Omit<DealFeedRow, "fetchedAt"> {
    worth?: number | null;
    code?: string;
}
/** 解析 RSS 2.0 / Atom，统一成同一条目形状。 */
export interface FeedEntry {
    title: string;
    link: string;
    publishedAt: string | null;
    summary: string;
    categories: string[];
    rawSummary: string;
}
export declare function parseFeed(xml: string): FeedEntry[];
export declare const RADAR_SOURCES: DealSource[];
