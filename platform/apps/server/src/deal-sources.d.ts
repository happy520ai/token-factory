import type { DealFeedRow, Store } from "@coding-hub/core";
type FeedRow = Omit<DealFeedRow, "fetchedAt">;
export interface DealSource {
    id: string;
    name: string;
    homepage: string;
    fetch(): Promise<FeedRow[]>;
}
export declare const DEAL_SOURCES: DealSource[];
export interface DealSourceStatus {
    id: string;
    name: string;
    homepage: string;
    ok: boolean;
    count: number;
    error: string | null;
    at: number;
}
type Log = (level: "info" | "warn", message: string) => void;
/** 抓取并落库所有源；每源独立成败，返回可供页面展示的状态。 */
export declare function syncDealFeed(store: Store, log: Log): Promise<DealSourceStatus[]>;
export {};
