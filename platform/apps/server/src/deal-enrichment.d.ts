import type { DealFeedRow } from "@coding-hub/core";

export type DealObtainMode = "free" | "conditional" | "lottery" | "trial" | "promo" | "paid" | "unknown";
export interface DealEnrichment {
  obtain: DealObtainMode;
  category: string;
  contentKind: "freebie" | "news" | "info";
  isFreebie: boolean;
  isFresh: boolean;
  isExpired: boolean;
  isStale: boolean;
  ageDays: number | null;
  score: number;
  quality: number;
  review: "rules";
  reason: string;
  codes: string[];
}
export type EnrichedDeal<T extends DealFeedRow = DealFeedRow> = T & DealEnrichment;
export declare function enrichDeal<T extends DealFeedRow>(row: T, now?: number): EnrichedDeal<T>;
export declare function filterDeals<T extends DealFeedRow & DealEnrichment>(items: T[], filters?: {
  q?: string;
  obtain?: string;
  category?: string;
  kind?: string;
  freebieOnly?: boolean;
  freshOnly?: boolean;
  maxAgeDays?: number;
  minScore?: number;
}): T[];
