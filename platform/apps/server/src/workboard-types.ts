/**
 * 工作看板（work board）的数据契约。
 *
 * 看板把「谁在供模型」和「最近的请求发生了什么」放在一起：
 * - `supplies` 是账号 × 模型的供给关系（谁能服务哪个模型、跑了多少、成功率如何）；
 * - `requests` 是窗口内的请求明细（引擎明细优先，网关层补 Magpie，实时行兜底）。
 *
 * 口径纪律（不许用估算冒充事实）：
 * - 缺测一律 `null`，不写 0；
 * - Agent2API 明细与平台网关层会重叠，聚合优先明细，不重复计数；
 * - Magpie 只有 provider 级身份，没有单 key 账号归属；
 * - 实时行只在网关层，没有账号归属，绝不摊到账号统计里。
 */

import type { MeshAccountRow } from "./mesh.js";

/** 看板的引擎口径。 */
export type WorkBoardEngine = "agent2api" | "magpie";

/** 引擎筛选：`all` 表示两个引擎都看。 */
export type WorkBoardEngineFilter = "all" | WorkBoardEngine;

/** 统计窗口（小时）。 */
export type WorkBoardWindow = 1 | 24 | 168 | "today";
export type WorkBoardHistoryGrain = "hour" | "day" | "week" | "month" | "year";

export interface WorkBoardHistoryPoint {
  bucket: string;
  requests: number;
  successes: number;
  errors: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  measuredUsageRequests: number;
  missingUsageRequests: number;
}

export interface WorkBoardHistory {
  grain: WorkBoardHistoryGrain;
  from: string;
  to: string;
  generatedAt: number;
  points: WorkBoardHistoryPoint[];
  notes: string[];
}

/** 请求状态筛选。 */
export type WorkBoardStatusFilter = "all" | "success" | "error" | "active";

/** 已归一化、带边界校验的查询参数。 */
export interface WorkBoardQuery {
  hours: WorkBoardWindow;
  engine: WorkBoardEngineFilter;
  accountId: string | null;
  model: string | null;
  status: WorkBoardStatusFilter;
  limit: number;
  offset: number;
}

/** 看板汇总（窗口级，不是当前分页）。 */
export interface WorkBoardSummary {
  /**
   * 接入账号总数（调度网账号表，含停用账号；受 engine / accountId 筛选影响）。
   * 不是「窗口内有流量的账号数」——那是 `trafficAccounts`。
   */
  accounts: number;
  /** 窗口内有供给的模型数。 */
  models: number;
  /** 窗口内产生过供给关系的账号数（账号 × 模型去重后的账号）。 */
  trafficAccounts: number;
  /** 窗口内请求数（含进行中的实时行）。 */
  requests: number;
  errors: number;
  /** 0~1；无成功/失败样本时为 null。 */
  successRate: number | null;
  /** 平均耗时（ms）；无有效样本时为 null。 */
  avgMs: number | null;
  /** 引擎上报的首响应字节时间（TTFB），不是严格的 token 时间。 */
  avgTtftMs: number | null;
  /** completion_tokens ÷ 有效生成时长；无有效样本时为 null。 */
  tokensPerSecond: number | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  measuredUsageRequests?: number;
  missingUsageRequests?: number;
  successes?: number;
  /** 进行中的实时请求数（网关层）。 */
  active: number;
}

/** 账号最近使用事实的证据来源。 */
export type WorkBoardLastUsedSource = "agent2api" | "gateway";

/**
 * 看板返回的账号清单行。
 *
 * 在 mesh 缓存行的基础上补一项「绝对最近使用」事实：
 * - `lastUsedAt` 来自本地明细库（Agent2API requests 全历史非 test 行的 MAX(ts)），
 *   或网关 gateway_requests 里 engine='magpie' 的 provider MAX(ts)；
 * - `lastUsedSource` 标注该时间的证据来源，时间未知时为 null、不伪造天数。
 *
 * mesh 缓存本身的 lastUsedAt 只有 30 天窗口，不能代表账号的绝对最近使用。
 */
export interface WorkBoardAccountRow extends MeshAccountRow {
  lastUsedSource: WorkBoardLastUsedSource | null;
}

/** 一条「账号 × 模型」的供给关系。 */
export interface WorkBoardSupply {
  engine: WorkBoardEngine;
  accountId: string;
  accountName: string;
  provider: string;
  model: string;
  enabled: boolean;
  blocked: boolean;
  /** 引擎侧候选状态；Magpie 固定为 `provider`（provider 级，无单 key 身份）。 */
  state: string;
  requests: number;
  errors: number;
  /** 0~1；无样本时为 null。 */
  successRate: number | null;
  avgMs: number | null;
  /** 引擎上报的首个响应字节时间（TTFB），不是严格的 token 时间。 */
  avgTtftMs: number | null;
  tokensPerSecond: number | null;
  outputTokens: number | null;
  lastUsedAt: number | null;
}

/** 一条请求记录（不含 prompt / key / payload / 响应正文）。 */
export interface WorkBoardRequest {
  id: string | number;
  source: "agent2api" | "gateway" | "live";
  ts: number;
  engine: WorkBoardEngine | "unknown";
  provider: string | null;
  accountId: string | null;
  accountName: string | null;
  model: string;
  upstreamModel: string | null;
  status: number | null;
  state: "active" | "success" | "error" | "unknown";
  ms: number | null;
  ttftMs: number | null;
  /** Input tokens include cached tokens where the engine reports a prompt total. */
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokensPerSecond: number | null;
  attempts: number | null;
  error: string | null;
  stream: boolean | null;
}

/** 看板快照。 */
export interface WorkBoardSnapshot {
  generatedAt: number;
  since: number;
  until: number;
  summary: WorkBoardSummary;
  /** 账号清单（复用调度网缓存，不重新刷队列；每行补绝对最近使用事实）。 */
  accounts: WorkBoardAccountRow[];
  supplies: WorkBoardSupply[];
  requests: {
    items: WorkBoardRequest[];
    total: number;
    limit: number;
    offset: number;
  };
  notes: string[];
}
