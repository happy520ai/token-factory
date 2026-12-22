import { arenaSafeError } from "./arena-support.js";

export interface EngineStatus {
  id: string;
  title: string;
  status: string;
  pid: number | null;
  detail: string;
  restarts: number;
  lastHealth: number | null;
  lastError: string | null;
}

export interface UsageSummary {
  requests: number;
  successes: number;
  tokens: number;
  cacheHitTokens: number;
  updatedAt: number;
}

export interface StatusResponse {
  engines: EngineStatus[];
  gateway: { requests: number; errors: number; avgMs: number };
  summaries: { magpie: UsageSummary | null; agent2api: UsageSummary | null };
  accounts: { magpie: number; agent2api: number };
  tokens: number;
  routes: number;
  defaultEngine: string;
  readiness: { magpie: string | null; agent2api: string | null };
  config: {
    host: string;
    port: number;
    dataDir: string;
    enginesDir: string;
    adminTokenPath: string;
    ports: Record<string, number>;
  };
}

export interface TokenRecord {
  id: string;
  name: string;
  kind: string;
  masked: string;
  createdAt: number;
  disabled: boolean;
  lastUsedAt: number | null;
}

export interface RouteRecord {
  id: string;
  pattern: string;
  engine: string;
  targetModel: string | null;
  priority: number;
  enabled: boolean;
}

export interface AccountRecord {
  engine: string;
  engineId: string;
  provider: string;
  name: string;
  enabled: boolean;
  payload: Record<string, unknown>;
  updatedAt: number;
}

export interface UsageDay {
  date: string;
  engine: string;
  requests: number;
  successes: number;
  tokens: number;
  cacheHitTokens: number;
}

/** One model's consumption in the selected window. */
export interface ModelUsageRow {
  engines: string[];
  model: string;
  name: string;
  provider?: string;
  calls: number;
  errors: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number | null;
  unpricedCalls: number;
  share: number;
  cacheRate: number;
}

export interface ModelUsageSnapshot {
  windowDays: number;
  generatedAt: number;
  totals: {
    calls: number;
    errors: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    totalTokens: number;
    cost: number;
    unpricedCalls: number;
    models: number;
  };
  rows: ModelUsageRow[];
  daily: Array<{ date: string; magpie: UsageDay | null; agent2api: UsageDay | null }>;
  notes: string[];
}

export interface QuotaWindow {
  name: string;
  used?: number;
  remaining?: number;
  display?: string;
  unlimited?: boolean;
  unit?: string;
  balance?: number;
  resetsAt?: number | null;
}

export interface QuotaRecord {
  engine: string;
  engineId: string;
  provider: string;
  name: string;
  kind: string;
  plan?: string;
  user?: string;
  balance?: string;
  error?: string;
  windows: QuotaWindow[];
  updatedAt?: number | null;
}

export interface QuotaSnapshot {
  updatedAt: number;
  items: QuotaRecord[];
}

export interface SnowManagedAccount {
  userId: number;
  label: string;
  hasAccessToken: boolean;
  providerId: string | null;
  engineAccountId: string | null;
  checkinStatus?: "pending" | "checked_in" | "claimed" | "error";
  checkedInToday?: boolean;
  checkinDate?: string | null;
  checkedAt?: number | null;
  lastError?: string | null;
  createdAt?: number;
}

export interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  protocol?: string;
  enabled?: boolean;
  models?: Array<Record<string, unknown>>;
  accountCount?: number;
}

export interface Agent2ApiProvider {
  id: string;
  label: string;
  count: number;
  category?: string;
  source?: string;
}

/** A model advertised by the merged gateway catalog (`GET /api/models`). */
export interface CatalogModel {
  id: string;
  name?: string;
  ownedBy?: string;
  /** Upstream declares a selectable reasoning effort. */
  supportsReasoning?: boolean;
  /** Selectable levels, normalised across engines (low/medium/high/xhigh/max…). */
  reasoningLevels?: string[];
  reasoningSource?: string;
  /** Model class: chat / image / video / audio. */
  kind?: string;
  /** Modalities the model accepts. */
  inputModalities?: string[];
  /** Modalities the model produces — this is what says if it draws or films. */
  outputModalities?: string[];
  /** Can be asked to draw from a prompt (`/v1/images/generations`). */
  supportsImageGeneration?: boolean;
  /** Accepts reference images and redraws them (`/v1/images/edits`). */
  supportsImageEditing?: boolean;
}

export interface ModelMapping {
  alias: string;
  target: string;
  provider: string;
  enabled: boolean;
  carried?: boolean;
  dangling?: boolean;
  isDefault?: boolean;
  reasoning?: string | null;
}

/** ACP Agent 会话摘要。 */
export interface AcpSessionSummary {
  id: string;
  title: string;
  cwd: string;
  status: "starting" | "idle" | "busy" | "error" | "closed";
  approval: "deny" | "allow";
  createdAt: number;
  lastUsedAt: number;
  stopReason: string | null;
  error: string | null;
  promptChars: number;
}

export interface AcpSessionEvent {
  seq: number;
  at: number;
  type: string;
  text?: string;
  raw?: unknown;
}

export interface AcpStatus {
  configured: boolean;
  issues: string[];
  sessions: AcpSessionSummary[];
  agents: Array<{ owner: string; pid: number | null; alive: boolean; stderrTail: string }>;
}

export interface GushSessionSummary {
  id: string;
  owner: string;
  title: string;
  cwd: string;
  model: string;
  status: "starting" | "idle" | "busy" | "error" | "closed";
  createdAt: number;
  lastUsedAt: number;
  turnId: string | null;
  error: string | null;
  promptChars: number;
}
export interface GushSessionEvent { seq: number; at: number; type: string; text?: string; raw?: unknown }
export interface GushStatus { configured: boolean; issues: string[]; binary: string; authPath: string; model: string; workspace: string; sessions: GushSessionSummary[]; limits: { maxSessions: number; idleMinutes: number } }

/** CCode 官方 CLI 托管终端：一条会话的摘要（服务端直接返回该对象）。 */
export interface CCodeSessionSummary {
  id: string;
  title: string;
  status: "running" | "exited";
  createdAt: number;
  lastActivityAt: number;
  exitCode: number | null;
  cols: number;
  rows: number;
}

/** GET /api/ccode/status：官方 CLI 与托管账号就绪状态 + 当前用户会话列表。 */
export interface CCodeStatus {
  version: string;
  model: string;
  installed: boolean;
  terminalInstalled: boolean;
  configured: boolean;
  managedAccount: { id: string; label: string } | null;
  ready: boolean;
  issues: string[];
  home: string;
  workspace: string;
  sessions: CCodeSessionSummary[];
  limits: { maxSessions: number; idleMinutes: number };
}

/** 终端 WebSocket 服务端 → 客户端事件（replay 以后续 output 消息下发）。 */
export type CCodeServerEvent =
  | { type: "ready"; session: CCodeSessionSummary }
  | { type: "output"; data: string }
  | { type: "exit"; exitCode: number | null }
  | { type: "error"; message: string };

/** 终端 WebSocket 客户端 → 服务端消息。 */
export type CCodeClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number };

/** Official PhanthyWork GUI sidecar bridge session. */
export interface PhanthyGuiSession {
  id: string;
  title?: string;
  createdAt?: string;
  modifiedAt?: string;
  messageCount?: number;
  projectPath?: string;
  projectRoot?: string;
  workDir?: string;
  workDirExists?: boolean;
  permissionMode?: string;
  runtimeProviderId?: string | null;
  runtimeModelId?: string | null;
  [key: string]: unknown;
}

export type PhanthyGuiMessage = Record<string, unknown>;

export interface PhanthyGuiModel {
  id: string;
  name?: string;
  description?: string;
  recommended?: boolean;
  reasoningVariants?: string[];
  tier?: string;
  capabilities?: Record<string, unknown>;
}

export interface PhanthyGuiStatus {
  ready: boolean;
  configured: boolean;
  installed: boolean;
  version: string;
  baseUrl: string;
  sessions: PhanthyGuiSession[];
  issues?: string[];
}

export interface OnboardOAuthStart {
  authUrl?: string;
  url?: string;
  state: string;
  instructions?: string;
  manualCallback?: boolean;
}

export interface OnboardOAuthStatus {
  pending: boolean;
  session?: { accountUid?: string; nickname?: string | null };
  error?: string;
}

/** 每日自动签到状态；旧版本服务可能不返回该字段。 */
export interface QuworkDailyCheckin {
  status: "pending" | "claimed" | "wechat_required" | "unavailable" | "error";
  lastCheckedAt: number | null;
  lastClaimedAt: number | null;
  nextAttemptAt: number | null;
  points: number | null;
  consecutiveDays: number | null;
  lastError: string | null;
}

export interface QuworkManagedRecord {
  id: string;
  alias: string;
  userId: string;
  enabled: boolean;
  hasSession: boolean;
  needsLogin: boolean;
  accessTokenExpiresAt: number | null;
  lastRefreshAt: number | null;
  lastSyncAt: number | null;
  lastError: string | null;
  refreshCount: number;
  syncCount: number;
  pendingSync: boolean;
  nextAttemptAt: number | null;
  /** 旧服务不返回签到状态，面板按「等待首次检查」展示。 */
  dailyCheckin?: QuworkDailyCheckin;
}

export interface QuworkCaptchaConfig {
  enabled: boolean;
  region: string;
  prefix: string;
  sceneId: string;
}

export interface QuworkImportResult {
  providerId: string;
  accountId: string;
  created: boolean;
  accountCreated: boolean;
  tokenSynced: boolean;
  alias?: string;
}

export interface BenefitItem {
  slug: string;
  provider: string;
  status: string;
  freeModels: number;
  maxContext: number | null;
  protocols: string[];
  tagline: string;
  baseUrl: string;
  apiKeyUrl: string;
  fetchedAt: number;
  poolStatus: "connected" | "partial" | "missing";
  matched: string[];
  modelCount: number;
  probeStatus: "ok" | "failed" | null;
  probeError: string;
  probeAt: number | null;
}

export interface BenefitsSnapshot {
  items: BenefitItem[];
  syncedAt: number | null;
  syncError: string | null;
}

/** 一次生图的结果：图已落盘，`url` 用来在面板里预览。 */
export interface ImageGenResult {
  ok: boolean;
  /** 落盘后的绝对路径。 */
  path: string;
  /** 落盘文件名。 */
  fileName: string;
  /** 图片字节数。 */
  bytes: number;
  /** 上游回传的尺寸（如 1024x1024）。 */
  size?: string;
  /** 上游回传的模型名。 */
  model?: string;
  /** 控制台取图地址（`/api/image/files/<name>`）。 */
  url: string;
}

/** AI Horde 托管配置：Key 加密存服务端，面板只拿掩码不拿明文。 */
export interface HordeConfig {
  configured: boolean;
  keyMasked: string | null;
}

/** AI Horde 异步任务状态。 */
export type HordeJobState = "queued" | "processing" | "completed" | "failed" | "cancelled";

/** AI Horde 任务快照：提交（202）/ 轮询 / 取消共用同一形状。 */
export interface HordeJobSnapshot {
  id: string;
  state: HordeJobState;
  model: string;
  size: string;
  /** 排队位置（queued 时服务端尽力返回）。 */
  queue_position?: number;
  /** 预计等待秒数（queued 时服务端尽力返回）。 */
  wait_time?: number;
  error?: string;
  /** completed 时返回，与同步生图结果同形状（图已由服务端落盘）。 */
  result?: ImageGenResult;
}

/** AIHOT「Token 羊毛」条目。 */
export interface AihotDeal {
  id: string;
  kind: string;
  title: string;
  provider: string;
  detail: string;
  url: string;
  evidence: string;
  validity: string;
  label: string;
  face: string;
  yuan: number | null;
  models: string[];
  endsAt: string | null;
  clientOnly: boolean;
  desktopOnly: boolean;
  realName: boolean;
  studentOnly: boolean;
  autoRenews: boolean;
  verifiedAt: string | null;
  tags: string[];
  providerId: string;
  inPool: boolean;
  accountCount: number;
  expired: boolean;
  /** 引擎是否支持该 provider（决定能否一键接入） */
  onboardable: boolean;
  /** 已经落在哪个引擎 */
  engine: "agent2api" | "magpie" | null;
  /** 聚合来源（aihot / freellm / …） */
  source: string;
  sourceName: string;
  baseUrl: string;
  apiKeyUrl: string;
  fetchedAt: number;
  firstSeenAt: number;
  /** 活动价值（原价/折算金额），null 表示源未提供。 */
  worth: number | null;
  /** 兑换码/优惠码。 */
  code: string;
  obtain: "free" | "conditional" | "lottery" | "trial" | "promo" | "paid" | "unknown";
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
  /** 注册表补出的元数据（有 baseUrl 就能接） */
  registry: {
    slug: string;
    name: string;
    baseUrl: string;
    apiKeyUrl: string;
    protocols: string[];
    engineHint: string;
  } | null;
  connectable: boolean;
  /** 今日签到状态（引擎按 provider 聚合） */
  checkin: { done: number; total: number } | null;
}

export interface AihotSnapshot {
  items: AihotDeal[];
  syncedAt: number | null;
  syncError: string | null;
}

export interface DealSourceStatus {
  id: string;
  name: string;
  homepage: string;
  ok: boolean;
  count: number;
  error: string | null;
  at: number;
}

export interface DealsSnapshot {
  items: AihotDeal[];
  sources: DealSourceStatus[];
  /** 服务端过滤前的条目总数。 */
  total: number;
  /** 时效性条目（未过期、未过旧）数量。 */
  freshCount: number;
  /** 判定为真福利的条目数量。 */
  freebieCount: number;
}

/** 福利流筛选条件（与服务端 filterDeals 同口径）。 */
export interface DealFilters {
  source?: string;
  q?: string;
  obtain?: string;
  category?: string;
  kind?: string;
  freebieOnly?: boolean;
  freshOnly?: boolean;
  maxAgeDays?: number;
  minScore?: number;
}

/** 引擎支持的 provider 及其接入方式。 */
export interface OnboardCapability {
  providerId: string;
  label: string;
  mode: "oauth" | "token" | "sms" | "browser";
  count: number;
}

/** 手机扫码登录：一个局域网授权页地址配一张二维码。 */
export interface PairingOption {
  url: string;
  /** data:image/png;base64 二维码。 */
  image: string;
  address: string;
}

export interface PairingStart {
  id: string;
  /** true 表示这是首次绑定（需要在电脑上再确认一次）。 */
  first: boolean;
  expiresAt: number;
  options: PairingOption[];
}

export type PairingState = "waiting" | "scanned" | "approved";

export interface PairingPoll {
  state: PairingState;
  first: boolean;
  name: string | null;
  expiresAt: number;
}

export interface PairingDevice {
  id: string;
  name: string;
  createdAt: number;
}

export interface WebLoginSession {
  id: string;
  providerId: string;
  label: string;
  status: "starting" | "pending" | "verifying" | "complete" | "cancelled" | "expired" | "error";
  expiresAt: number;
  viewport: { width: number; height: number };
  hostname?: string;
  accountId?: string;
  error?: string;
  syncPending?: boolean;
}

export interface OnboardStart {
  mode: "oauth" | "token" | "sms" | "browser";
  providerId: string;
  label: string;
  authUrl?: string;
  state?: string;
  instructions?: string;
  manualCallback?: boolean;
}

export interface OnboardStatus {
  pending: boolean;
  accountId?: string;
  error?: string;
}

export interface Agent2ApiPluginProvider {
  id: string;
  label: string;
  enabled: boolean;
  loaded: boolean;
  notes?: string;
}

export interface Agent2ApiPlugin {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  signed?: boolean;
  providers?: Agent2ApiPluginProvider[];
  error?: string;
}

export interface Agent2ApiPluginsResponse {
  packs: Agent2ApiPlugin[];
  updates?: unknown[];
  [key: string]: unknown;
}

export interface Agent2ApiReleaseItem {
  id: string;
  name: string;
  version: string;
  official?: boolean;
  page?: string;
  notes?: string;
  prerelease?: boolean;
  error?: string;
  reason?: string;
}

export interface Agent2ApiReleaseResponse {
  plugins: Agent2ApiReleaseItem[];
  available?: number;
  checkedAt?: number;
  error?: string;
  [key: string]: unknown;
}

export interface Agent2ApiPluginOperation {
  id: string;
  action: string;
  stage: string;
  active: boolean;
  done: boolean;
  received?: number;
  total?: number;
  percent?: number;
  version?: string;
  error?: string;
  result?: unknown;
}

export interface CheckinProviderOption {
  id: string;
  label: string;
  builtinTime?: string | null;
}

export interface CheckinSchedule {
  id: string;
  label?: string;
  displayLabel?: string;
  enabled: boolean;
  time: string;
  timeEnd?: string;
  providers: string[];
  nextRunAt?: number | null;
  lastFiredToday?: boolean;
  lastResult?: unknown;
}

export interface CheckinState {
  enabled: boolean;
  running: boolean;
  providerOptions: CheckinProviderOption[];
  schedules: CheckinSchedule[];
  time?: string;
  [key: string]: unknown;
}

/** One account's daily check-in state, grouped by provider. */
export interface CheckinAccount {
  id: string;
  name: string;
  available?: boolean;
  checkinAt?: number | null;
  checkedInToday?: boolean;
  streakDays?: number;
  edition?: string | null;
}

export interface CheckinProviderGroup {
  id: string;
  label: string;
  accounts: CheckinAccount[];
  doneCount: number;
  totalCount: number;
}

export interface CheckinCenter {
  daily: {
    providers: CheckinProviderGroup[];
    outOfScope: Array<{ label: string; reason: string; count: number }>;
    todayDone: number;
    todayEligible: number;
  };
  [key: string]: unknown;
}

/** Per-attempt check-in ledger row (engine view). */
export interface CheckinRecordItem {
  rowId?: number;
  ts: number;
  accountId?: string;
  accountName?: string;
  provider?: string;
  providerId?: string;
  source?: string;
  outcome?: string;
  reason?: string;
  message?: string;
  error?: string;
  keptActive?: boolean;
}

/** Quota reading before/after one manual refresh (backend-computed diff). */
export interface UsageChangeItem {
  engineId: string;
  name: string;
  provider: string;
  before: string;
  after: string;
  changed: boolean;
  error?: string;
}

export interface RoutingAccountAssessment {
  accountId: string;
  accountName: string;
  state: "pass" | "unverified" | "degraded";
  reasons: string[];
  samples: number;
  successRate: number | null;
  avgFirstResponseMs: number | null;
  tokensPerSecond: number | null;
}

export interface RoutingPolicyModel {
  model: string;
  strategy: "order" | "rotate";
  providers: string[];
  excluded: number;
  expiring: number;
  guarded?: number;
  unverified?: number;
  assessments?: RoutingAccountAssessment[];
  /** 该模型由手动优先账号承载时返回账号 ID；旧服务可能缺省。 */
  preferredAccountId?: string | null;
}

export interface RoutingPolicySnapshot {
  enabled: boolean;
  expiryDays: number;
  intervalMs: number;
  mode: "expiry" | "spread" | "idle" | "error" | "manual";
  /** 手动优先的单个全局 Agent2API 账号；null = 自动策略（取消优先）。 */
  preferredAccountId: string | null;
  running: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  updatedAt: number | null;
  expiring: Array<{ id: string; name: string; provider: string; expiresAt: number }>;
  models: RoutingPolicyModel[];
  scopeSize?: number;
  queueFailed?: number;
  creditWarnings?: Array<{ accountId: string; accountName: string; reason: string }>;
  performance?: {
    windowMs: number;
    minSamples: number;
    minSuccessRate: number;
    maxFirstResponseMs: number;
    minTokensPerSecond: number;
    available: boolean;
    note: string | null;
  };
}

export interface RecommendedAccount {
  id: string;
  name: string;
  provider: string;
  remaining: number;
  expiresAt: number;
}

export interface RecommendedModel {
  model: string;
  providers: string[];
  reason: string;
  score: number;
  urgency: number;
  availableAccounts: number;
  expiringAccounts: RecommendedAccount[];
  soonestExpiry: number | null;
  mode: "expiry" | "spread";
}

export interface RecommendationsSnapshot {
  generatedAt: number;
  mode: "expiry" | "spread";
  expiryDays: number;
  items: RecommendedModel[];
  expiringAccounts: number;
  note: string;
}

export type MeshAccountStatus =
  | "ok"
  | "expiring"
  | "idle"
  | "empty"
  | "disabled"
  | "degraded"
  | "throttled"
  | "unknown";

export interface MeshAccountRow {
  id: string;
  engine: "agent2api" | "magpie";
  provider: string;
  name: string;
  enabled: boolean;
  priority: number | null;
  remaining: number | null;
  soonestExpiry: number | null;
  lastUsedAt: number | null;
  requests: number;
  errors: number;
  credentialErrors: number;
  capacityErrors: number;
  successRate: number | null;
  modelCount: number;
  status: MeshAccountStatus;
  flags: string[];
}

export interface MeshModelCell {
  accountId: string;
  name: string;
  provider: string;
  state: string;
  blocked: boolean;
  remaining: number | null;
  expiry: number | null;
}

export interface MeshModelRow {
  model: string;
  available: number;
  blocked: number;
  accounts: MeshModelCell[];
}

export type MeshActionKind = "enable" | "disable" | "priority" | "checkin" | "refresh";

export interface MeshAction {
  id: string;
  kind: MeshActionKind;
  accountId: string;
  accountName: string;
  provider: string;
  current: string;
  proposed: string;
  reason: string;
  severity: "info" | "warn" | "critical";
}

export interface MeshSummary {
  accounts: number;
  enabled: number;
  disabled: number;
  expiring: number;
  idle: number;
  empty: number;
  degraded: number;
  models: number;
  actions: number;
}

export interface MeshSnapshot {
  generatedAt: number;
  options: { usageDays: number; expiryWarnDays: number; idleDays: number; maxModels: number };
  summary: MeshSummary;
  accounts: MeshAccountRow[];
  models: MeshModelRow[];
  actions: MeshAction[];
  notes: string[];
}

export interface MeshManufactureProvider {
  id: string;
  label: string;
  accounts: number;
  done: number;
  pending: number;
}

export interface MeshManufacture {
  generatedAt: number;
  autoCheckin: boolean | null;
  running: boolean | null;
  providers: MeshManufactureProvider[];
  todayDone: number;
  todayEligible: number;
  note: string;
  unconnectedBenefits?: number | null;
}

/** 一轮模型目录同步的台账行（`catalog-sync.ts` 的 CatalogSyncProviderRow）。 */
export interface CatalogSyncProviderRow {
  provider: string;
  label: string;
  status: "refreshed" | "skipped" | "failed" | "unknown";
  message: string;
  count: number | null;
  accountId: string | null;
}

/** 冷账号唤醒的一行结果。 */
export interface CatalogSyncRevivalRow {
  provider: string;
  label: string;
  accountId: string;
  accountName: string;
  outcome: "revived" | "reverted" | "no-candidate" | "no-model" | "unavailable";
  model: string | null;
  detail: string;
  category?: "ok" | "credential" | "egress" | "upstream" | "unknown";
}

export interface CatalogSyncReport {
  at: number;
  durationMs: number;
  refreshed: number;
  skipped: number;
  failed: number;
  models: number;
  providers: CatalogSyncProviderRow[];
  gaps: string[];
  revival: CatalogSyncRevivalRow[];
  error: string | null;
}

export interface MagpieState {
  profiles: Array<Record<string, unknown>>;
  agents: Array<Record<string, unknown>>;
  raw?: Record<string, unknown>;
}

export interface MagpieProvidersResponse {
  providers: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface MagpieGroupsResponse {
  groups: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface GatewayDebugSettings {
  enabled: boolean;
  retentionDays: number;
  maxBytes: number;
}

export interface GatewayDebugListItem {
  id: number;
  ts: number;
  tokenId: string | null;
  engine: string;
  model: string;
  status: number;
  ms: number;
  stream: boolean;
  truncated: boolean;
  requestBytes: number;
  responseBytes: number;
}

export interface GatewayDebugEntry extends GatewayDebugListItem {
  requestId: string | null;
  requestBody: string;
  responseBody: string;
}

/** 直连语音提供商（Rime）。密钥由控制面加密托管，不经过引擎。 */
export interface VoiceKeyRecord {
  id: string;
  providerId: string;
  label: string;
  masked: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  lastFailureAt: number | null;
  uses: number;
  failures: number;
}

export interface VoiceProviderRecord {
  id: string;
  name: string;
  protocol: string;
  enabled: boolean;
  createdAt: number;
  keyCount: number;
  keys: VoiceKeyRecord[];
}

export interface VoiceProtocolModel {
  id: string;
  label: string;
  languages: string[];
  maxChars: number;
}

export interface VoiceProtocolDescriptor {
  id: string;
  label: string;
  stt: boolean;
  sttLanguages: string[];
  models: VoiceProtocolModel[];
}

export interface VoiceCatalogSummary {
  models: number;
  voices: number;
  languages: string[];
}

export interface VoiceProvidersResponse {
  providers: VoiceProviderRecord[];
  protocols: VoiceProtocolDescriptor[];
  catalog: VoiceCatalogSummary | null;
}

export interface BiviaKeyRecord {
  id: string;
  label: string;
  masked: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  lastFailureAt: number | null;
  uses: number;
  failures: number;
}

export interface BiviaKeysResponse {
  keys: BiviaKeyRecord[];
  baseUrl: string;
  endpoints: string[];
}

/** 工作看板的引擎口径。 */
export type WorkBoardEngine = "agent2api" | "magpie";

/** 看板统计窗口；today 使用本地日历日。 */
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

/** 看板请求的状态筛选。 */
export type WorkBoardStatusFilter = "all" | "success" | "error" | "active";

/** 一条「账号 × 模型」供给关系。 */
export interface WorkBoardSupply {
  engine: WorkBoardEngine;
  accountId: string;
  accountName: string;
  provider: string;
  model: string;
  enabled: boolean;
  blocked: boolean;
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

/** 一条请求记录（不含 prompt / key / payload）。 */
export interface WorkBoardRequest {
  id: string | number;
  source: "agent2api" | "gateway" | "live";
  ts: number;
  engine: "agent2api" | "magpie" | "unknown";
  provider: string | null;
  accountId: string | null;
  accountName: string | null;
  model: string;
  upstreamModel: string | null;
  status: number | null;
  state: "active" | "success" | "error" | "unknown";
  ms: number | null;
  ttftMs: number | null;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokensPerSecond: number | null;
  attempts: number | null;
  error: string | null;
  stream: boolean | null;
}

export interface WorkBoardSummary {
  /** 接入账号总数（含窗口内零流量与停用账号）。 */
  accounts: number;
  /** 窗口内有供给的模型数。 */
  models: number;
  /** 窗口内产生过供给关系的账号数。 */
  trafficAccounts: number;
  requests: number;
  errors: number;
  /** 0~1；无样本时为 null。 */
  successRate: number | null;
  avgMs: number | null;
  avgTtftMs: number | null;
  tokensPerSecond: number | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  measuredUsageRequests?: number;
  missingUsageRequests?: number;
  successes?: number;
  active: number;
}

export interface WorkBoardSnapshot {
  generatedAt: number;
  since: number;
  until: number;
  summary: WorkBoardSummary;
  accounts: Array<MeshAccountRow & { lastUsedSource?: "agent2api" | "gateway" | null }>;
  supplies: WorkBoardSupply[];
  requests: { items: WorkBoardRequest[]; total: number; limit: number; offset: number };
  notes: string[];
}

/** 手动添加网关模型时可选的账号目录。 */
export interface WorkBoardCatalogModel {
  id: string;
  name?: string;
  /** 该模型当前是否可被绑定。 */
  available: boolean;
  /** 不可绑定的原因（available=false 时说明）。 */
  reason?: string;
  /**
   * 提供商自己的模型 id。带前缀的自定义提供商对外名不同（xiaotu-gpt-6.1-terra
   * 对 gpt-6.1-terra）时才有；只有账号模型映射接口会填。
   */
  ownModel?: string;
}

export interface WorkBoardCatalogAccount {
  id: string;
  engine: WorkBoardEngine;
  provider: string;
  name: string;
  enabled: boolean;
  /**
   * `account` = 可以精确绑定到该账号；
   * `provider` = 只能落到该 provider 的 key 池（不是单 key 绑定）。
   */
  scope: "account" | "provider";
  models: WorkBoardCatalogModel[];
}

export interface WorkBoardCatalog {
  generatedAt: number;
  accounts: WorkBoardCatalogAccount[];
  notes: string[];
}

export interface WorkBoardGatewayCreateInput {
  engine: WorkBoardEngine;
  accountId: string;
  /** 上游真实模型 id。 */
  model: string;
  /** 对外别名（客户端使用的名字）。 */
  alias: string;
}

export interface WorkBoardGatewayCreateResult {
  ok: boolean;
  /** 最终对外暴露的 model id。 */
  gatewayModel: string;
  engine: WorkBoardEngine;
  accountId: string;
  model: string;
  /** 实际生效的绑定语义，前端必须原样展示。 */
  scope: "account" | "provider";
  created: boolean;
  message: string;
  notes: string[];
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
    ...options,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

/**
 * Arena 走网关 Key 鉴权（Bearer / x-api-key），不是管理员登录 Cookie。
 * 不复用 `request()`：不携带 same-origin cookie、不缓存凭据、不记录请求体。
 * 只回显服务端安全错误文本，AbortSignal 交给调用方实现取消。
 */
async function arenaRequest<T>(path: string, platformToken: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: "omit",
    ...options,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${platformToken}`,
      "x-api-key": platformToken,
      ...(options.headers ?? {}),
    },
  });
  const data = (await response.json().catch(() => ({}))) as T;
  if (!response.ok) throw new Error(arenaSafeError(data, response.status));
  return data;
}

/** Arena 能力探测：仅由用户手动点击触发，需平台 Token；响应字段不强依赖。 */
export function arenaCapabilities(platformToken: string, signal?: AbortSignal): Promise<unknown> {
  return arenaRequest<unknown>("/gw/arena/capabilities", platformToken, signal ? { signal } : {});
}

/** Arena 双路评估：非流式，副作用必须经调用方每次显式授权。 */
export function arenaEvaluate(body: Record<string, unknown>, platformToken: string, signal?: AbortSignal): Promise<unknown> {
  return arenaRequest<unknown>("/gw/arena/evaluations", platformToken, {
    method: "POST",
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Arena 浏览器中继状态：仅由用户手动点击触发，需同一个网关 Token。
 * 返回体保持不透明；broker 契约为布尔字段 { connected, pending, submitted, expiresAt }。
 */
export function arenaBrowserRelayStatus(platformToken: string, signal?: AbortSignal): Promise<unknown> {
  return arenaRequest<unknown>("/gw/arena/browser/status", platformToken, signal ? { signal } : {});
}

export const api = {
  login: (token: string) => request<{ ok: boolean }>("/api/login", { method: "POST", body: JSON.stringify({ token }) }),
  logout: () => request<{ ok: boolean }>("/api/logout", { method: "POST" }),
  session: () => request<{ authenticated: boolean; via?: string; engines?: EngineStatus[] }>("/api/session"),
  /** 扫码登录：生成二维码（仅在服务器本机、且 PLATFORM_PAIRING=1 时可用）。 */
  pairingStart: () => request<PairingStart>("/api/pairing/start", { method: "POST", body: "{}" }),
  pairingPoll: (id: string) => request<PairingPoll>("/api/pairing/poll", { method: "POST", body: JSON.stringify({ id }) }),
  pairingFinish: (id: string, confirm = false) =>
    request<{ ok: boolean }>("/api/pairing/finish", {
      method: "POST",
      body: JSON.stringify(confirm ? { id, confirm } : { id }),
    }),
  /** 已绑定手机列表（需要管理员身份）。 */
  pairingDevices: () => request<{ enabled: boolean; devices: PairingDevice[] }>("/api/pairing/devices"),
  pairingRevokeDevice: (id: string) =>
    request<{ ok: boolean }>(`/api/pairing/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  status: () => request<StatusResponse>("/api/status"),
  accounts: () => request<{ accounts: AccountRecord[] }>("/api/accounts"),
  quotas: () => request<{ magpie: QuotaSnapshot | null; agent2api: QuotaSnapshot | null }>("/api/quotas"),
  usage: () => request<{ daily: UsageDay[]; summaries: Record<string, unknown> }>("/api/usage"),
  usageModels: (days: number, refresh = false) =>
    request<ModelUsageSnapshot>(`/api/usage/models?days=${days}${refresh ? "&refresh=1" : ""}`),
  models: () => request<{ data: CatalogModel[] }>("/api/models"),
  tokens: () => request<{ tokens: TokenRecord[] }>("/api/tokens"),
  createToken: (name: string) =>
    request<{ token: string; record: TokenRecord }>("/api/tokens", { method: "POST", body: JSON.stringify({ name }) }),
  patchToken: (id: string, disabled: boolean) =>
    request(`/api/tokens/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ disabled }) }),
  deleteToken: (id: string) => request(`/api/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),
  routes: () => request<{ routes: RouteRecord[]; defaultEngine: string }>("/api/routes"),
  createRoute: (input: { pattern: string; engine: string; targetModel?: string | null; priority?: number }) =>
    request<{ route: RouteRecord }>("/api/routes", { method: "POST", body: JSON.stringify(input) }),
  deleteRoute: (id: string) => request(`/api/routes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setDefaultEngine: (engine: string) =>
    request(`/api/routes/default`, { method: "POST", body: JSON.stringify({ engine }) }),
  engineAction: (id: string, action: "start" | "stop" | "restart") =>
    request(`/api/engines/${id}/${action}`, { method: "POST" }),
  engineLogs: (id: string, lines = 200) =>
    request<{ lines: string[] }>(`/api/engines/${id}/logs?lines=${lines}`),
  uiLinks: () => request<{ links: Record<string, string>; keys: { agent2api: string } }>("/api/engines/ui-links"),
  events: () => request<{ events: Array<{ ts: number; level: string; scope: string; message: string }> }>("/api/events"),
  routingPolicy: () => request<RoutingPolicySnapshot>("/api/routing-policy"),
  runRoutingPolicy: () => request<RoutingPolicySnapshot>("/api/routing-policy/run", { method: "POST" }),
  /** 手动优先单个全局 Agent2API 账号（对其支持的模型优先）；null 取消优先、恢复自动策略。 */
  preferRoutingAccount: (accountId: string | null) =>
    request<RoutingPolicySnapshot>("/api/routing-policy/preferred-account", {
      method: "POST",
      body: JSON.stringify({ accountId }),
    }),
  recommendations: () => request<RecommendationsSnapshot>("/api/recommendations"),
  refreshRecommendations: () =>
    request<RecommendationsSnapshot>("/api/recommendations/refresh", { method: "POST" }),
  mesh: (refresh = false) => request<MeshSnapshot>(`/api/mesh${refresh ? "?refresh=1" : ""}`),
  refreshMesh: () => request<MeshSnapshot>("/api/mesh/refresh", { method: "POST" }),
  meshManufacture: (refresh = false) =>
    request<MeshManufacture>(`/api/mesh/manufacture${refresh ? "?refresh=1" : ""}`),
  applyMeshActions: (ids: string[]) =>
    request<{ results: Array<{ id: string; ok: boolean; error?: string }> }>("/api/mesh/apply", {
      method: "POST",
      body: JSON.stringify({ ids }),
    }),

  agent2apiProviders: () => request<{ providers: Agent2ApiProvider[] }>("/api/agent2api/providers"),
  customProviders: () => request<{ providers: CustomProvider[] }>("/api/agent2api/custom-providers"),
  createCustomProvider: (input: { name: string; baseUrl: string; apiKey?: string; protocol?: string }) =>
    request("/api/agent2api/custom-providers", { method: "POST", body: JSON.stringify(input) }),
  saveCustomModels: (providerId: string, models: Array<Record<string, unknown>>) =>
    request("/api/agent2api/custom-providers/models", {
      method: "POST",
      body: JSON.stringify({ providerId, models }),
    }),
  fetchCustomModels: (providerId: string) =>
    request<{ models: string[] }>("/api/agent2api/custom-providers/fetch-models", {
      method: "POST",
      body: JSON.stringify({ providerId }),
    }),
  removeCustomProvider: (providerId: string) =>
    request("/api/agent2api/custom-providers/remove", {
      method: "POST",
      body: JSON.stringify({ providerId }),
    }),
  addCustomAccount: (input: { provider: string; apiKey: string; name?: string }) =>
    request("/api/agent2api/accounts", { method: "POST", body: JSON.stringify(input) }),
  snowAccounts: () => request<{ accounts: SnowManagedAccount[] }>("/api/snow/accounts"),
  migrateLegacySnowAccounts: () => request<{ migrated: number; sourceRemoved: boolean; encryptedBackupRetained: boolean }>("/api/snow/accounts/migrate-legacy", {
    method: "POST", body: JSON.stringify({ confirm: true }),
  }),
  addSnowAccount: (input: { userId: number; label: string; accessToken?: string; inferenceApiKey: string }) =>
    request<{ account: SnowManagedAccount; modelRestrictedTo: string }>("/api/snow/accounts", {
      method: "POST", body: JSON.stringify(input),
    }),
  removeSnowAccount: (userId: number) =>
    request<{ removed: boolean; userId: number }>(`/api/snow/accounts/${encodeURIComponent(userId)}`, { method: "DELETE" }),

  voiceProviders: () => request<VoiceProvidersResponse>("/api/voice/providers"),
  createVoiceProvider: (input: { name: string; protocol: string }) =>
    request<{ provider: VoiceProviderRecord }>("/api/voice/providers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  removeVoiceProvider: (id: string) =>
    request("/api/voice/providers/remove", { method: "POST", body: JSON.stringify({ id }) }),
  enableVoiceProvider: (id: string, enabled: boolean) =>
    request("/api/voice/providers/enable", { method: "POST", body: JSON.stringify({ id, enabled }) }),
  addVoiceKeys: (providerId: string, keys: string[]) =>
    request<{ added: VoiceKeyRecord[] }>("/api/voice/keys", {
      method: "POST",
      body: JSON.stringify({ providerId, keys }),
    }),
  removeVoiceKey: (id: string) => request(`/api/voice/keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  enableVoiceKey: (id: string, enabled: boolean) =>
    request("/api/voice/keys/enable", { method: "POST", body: JSON.stringify({ id, enabled }) }),
  testVoiceKey: (input: { id?: string; key?: string; providerId?: string; model?: string }) =>
    request<{ result: { ok: boolean; error?: string; format?: string; bytes?: number } }>(
      "/api/voice/keys/test",
      { method: "POST", body: JSON.stringify(input) },
    ),
  biviaKeys: () => request<BiviaKeysResponse>("/api/bivia/keys"),
  addBiviaKeys: (keys: string[]) => request<{ added: BiviaKeyRecord[] }>("/api/bivia/keys", {
    method: "POST", body: JSON.stringify({ keys }),
  }),
  enableBiviaKey: (id: string, enabled: boolean) => request("/api/bivia/keys/enable", {
    method: "POST", body: JSON.stringify({ id, enabled }),
  }),
  removeBiviaKey: (id: string) => request(`/api/bivia/keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
  agent2apiModelMappings: () => request<{ mappings: ModelMapping[] }>("/api/agent2api/model-mappings"),
  addAgent2ApiModelMapping: (input: { provider: string; target: string; alias: string }) =>
    request<{ ok: boolean }>("/api/agent2api/model-mappings", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  removeAgent2ApiModelMapping: (input: { provider: string; target: string; alias: string }) =>
    request<{ ok: boolean }>("/api/agent2api/model-mappings/remove", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  refreshAgent2ApiModels: () =>
    request<{
      ok: boolean;
      refreshed: number;
      skipped: number;
      failed: number;
      total: number;
      results: Array<{ provider: string; label: string; status: string; message: string }>;
    }>("/api/agent2api/models/refresh", { method: "POST" }),
  /** 每日模型目录同步的台账：刷了哪些家、哪些家因为没有可用账号被跳过、冷账号唤醒结果。 */
  catalogSyncState: () =>
    request<{
      state: CatalogSyncReport | null;
      running: boolean;
      nextIntervalMs: number;
      enabled: boolean;
    }>("/api/models/sync"),
  runCatalogSync: (input: { revive?: boolean } = {}) =>
    request<CatalogSyncReport & { ok: boolean }>("/api/models/sync", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createAgent2ApiAccount: (input: { provider: string; name?: string; fields?: Record<string, unknown> }) =>
    request<Record<string, unknown>>("/api/agent2api/accounts", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateAgent2ApiAccount: (id: string, changes: Record<string, unknown>) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(changes),
    }),
  deleteAgent2ApiAccount: (id: string) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  onboardOAuth: (provider: string) =>
    request<OnboardOAuthStart>("/api/onboard/oauth", {
      method: "POST",
      body: JSON.stringify({ provider }),
    }),
  onboardOAuthStatus: (state: string) =>
    request<OnboardOAuthStatus>(`/api/onboard/oauth/status?state=${encodeURIComponent(state)}`),
  removeOnboardAccount: (id: string) =>
    request<Record<string, unknown>>(`/api/onboard/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  quworkConfig: () => request<QuworkCaptchaConfig>("/api/onboard/quwork/config"),
  quworkManaged: () => request<{ accounts: QuworkManagedRecord[] }>("/api/onboard/quwork/managed"),
  quworkSendCode: (phone: string, aliyunCaptcha: string) =>
    request<{ ok: boolean; cooldownSeconds: number }>("/api/onboard/quwork/sms/send", {
      method: "POST", body: JSON.stringify({ phone, aliyunCaptcha }),
    }),
  quworkLogin: (phone: string, code: string, name?: string) =>
    request<{ ok: boolean; account: QuworkManagedRecord }>("/api/onboard/quwork/login", {
      method: "POST", body: JSON.stringify({ phone, code, ...(name?.trim() ? { name: name.trim() } : {}) }),
    }),
  quworkSetEnabled: (id: string, enabled: boolean) =>
    request<{ ok: boolean; account: QuworkManagedRecord }>(`/api/onboard/quwork/managed/${encodeURIComponent(id)}`, {
      method: "PATCH", body: JSON.stringify({ enabled }),
    }),
  onboardQuworkImport: (name?: string) =>
    request<QuworkImportResult>("/api/onboard/quwork/import", {
      method: "POST",
      body: JSON.stringify(name?.trim() ? { name: name.trim() } : {}),
    }),
  benefits: () => request<BenefitsSnapshot>("/api/benefits"),
  refreshBenefits: () =>
    request<{ ok: boolean; count: number; syncedAt: number | null }>("/api/benefits/refresh", { method: "POST" }),
  connectBenefit: (input: {
    slug: string;
    token: string;
    name?: string;
    engine?: "auto" | "magpie" | "agent2api";
    mode?: "update" | "add";
  }) =>
    request<{
      mode: "native" | "custom" | "custom-existing" | "magpie" | "magpie-existing";
      engine: "agent2api" | "magpie";
      provider: string;
      models?: number;
      updated?: boolean;
      added?: boolean;
      reason: string;
      result: Record<string, unknown>;
    }>("/api/benefits/connect", { method: "POST", body: JSON.stringify(input) }),
  connectBenefitRotate: (input: {
    slug: string;
    token: string;
    name?: string;
    engine?: "auto" | "magpie" | "agent2api";
  }) =>
    request<{
      mode: "native" | "custom" | "custom-existing" | "magpie" | "magpie-existing";
      engine: "agent2api" | "magpie";
      provider: string;
      models?: number;
      added?: boolean;
      reason: string;
      result: Record<string, unknown>;
    }>("/api/benefits/connect-rotate", { method: "POST", body: JSON.stringify(input) }),
  connectAihotDeal: (input: {
    provider: string;
    baseUrl?: string;
    token: string;
    name?: string;
    engine?: "auto" | "magpie" | "agent2api";
  }) =>
    request<{
      mode: string;
      engine: "agent2api" | "magpie";
      provider: string;
      models?: number;
      reason: string;
      result: Record<string, unknown>;
    }>("/api/aihot/connect", { method: "POST", body: JSON.stringify(input) }),
  refreshBenefitModels: (slug: string) =>
    request<{ ok: boolean; provider: string; models: number }>("/api/benefits/refresh-models", {
      method: "POST",
      body: JSON.stringify({ slug }),
    }),
  probeBenefit: (slug: string) =>
    request<{ ok: boolean; slug: string; status: "ok" | "failed"; model: string; error: string; probedAt: number }>(
      "/api/benefits/probe",
      { method: "POST", body: JSON.stringify({ slug }) },
    ),
  probeAllBenefits: () =>
    request<{ ok: boolean; total: number; passed: number; failed: number; results: Array<Record<string, unknown>> }>(
      "/api/benefits/probe-all",
      { method: "POST" },
    ),
  dismissBenefit: (slug: string) =>
    request<{ ok: boolean }>("/api/benefits/dismiss", { method: "POST", body: JSON.stringify({ slug }) }),
  aihotDeals: () => request<AihotSnapshot>("/api/aihot/deals"),
  deals: (filters?: DealFilters) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters ?? {})) {
      if (value === undefined || value === null || value === "") continue;
      params.set(key, String(value));
    }
    const query = params.toString();
    return request<DealsSnapshot>(`/api/deals${query ? `?${query}` : ""}`);
  },
  refreshDeals: () => request<{ ok: boolean; sources: DealSourceStatus[] }>("/api/deals/refresh", { method: "POST" }),
  refreshAihotDeals: () =>
    request<{ ok: boolean; count: number; syncedAt: number | null }>("/api/aihot/deals/refresh", { method: "POST" }),
  onboardCapabilities: () => request<{ capabilities: OnboardCapability[] }>("/api/onboard/capabilities"),
  onboardStart: (provider: string) =>
    request<OnboardStart>("/api/onboard/start", { method: "POST", body: JSON.stringify({ provider }) }),
  loomySmsSend: (phone: string) => request<Record<string, unknown>>("/api/onboard/sms/send", { method: "POST", body: JSON.stringify({ phone }) }),
  loomySmsVerify: (input: { phone: string; code: string; msgid?: string; name?: string }) => request<Record<string, unknown>>("/api/onboard/sms/verify", { method: "POST", body: JSON.stringify(input) }),
  webLoginCapabilities: () => request<{ available: boolean; reason?: string; providers: Array<{ id: string; label: string }>; viewport: { width: number; height: number }; ttlMs: number }>("/api/onboard/browser/capabilities"),
  webLoginStart: (provider: string) => request<WebLoginSession>("/api/onboard/browser/start", { method: "POST", body: JSON.stringify({ provider }) }),
  webLoginStatus: (id: string) => request<WebLoginSession>(`/api/onboard/browser/${encodeURIComponent(id)}`),
  webLoginInput: (id: string, input: Record<string, unknown>) => request<{ ok: boolean }>(`/api/onboard/browser/${encodeURIComponent(id)}/input`, { method: "POST", body: JSON.stringify(input) }),
  webLoginComplete: (id: string) => request<WebLoginSession>(`/api/onboard/browser/${encodeURIComponent(id)}/complete`, { method: "POST", body: "{}" }),
  webLoginCancel: (id: string) => request<WebLoginSession>(`/api/onboard/browser/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" }),
  onboardStatus: (state: string) =>
    request<OnboardStatus>(`/api/onboard/status?state=${encodeURIComponent(state)}`),
  onboardWithToken: (input: { provider: string; token: string; name?: string }) =>
    request<{ ok: boolean; accountId: string; updated: boolean }>("/api/onboard/token", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  growth: (accountId: string) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(accountId)}/growth`),
  runGrowthTask: (accountId: string, code: string, mode: "full" | "claim" = "full") =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(accountId)}/growth/task`, {
      method: "POST",
      body: JSON.stringify({ code, mode }),
    }),
  growthSchool: (accountId: string, options: Record<string, unknown> = {}) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(accountId)}/growth/school`, {
      method: "POST",
      body: JSON.stringify(options),
    }),
  growthTravel: (accountId: string) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(accountId)}/growth/travel`, {
      method: "POST",
    }),
  travelSchedule: () => request<Record<string, unknown>>("/api/agent2api/travel-schedule"),
  onboarding: (accountId: string, refresh = false) =>
    request<Record<string, unknown>>(
      `/api/agent2api/accounts/${encodeURIComponent(accountId)}/onboarding${refresh ? "?refresh=1" : ""}`,
    ),
  claimOnboarding: (accountId: string) =>
    request<Record<string, unknown>>(
      `/api/agent2api/accounts/${encodeURIComponent(accountId)}/onboarding/claim`,
      { method: "POST" },
    ),
  // ── 生图 ──────────────────────────────────────────────────────────────
  imageModels: () =>
    request<{ items: Array<{ id: string; name?: string; ownedBy?: string }> }>("/api/image/models"),
  generateImage: (input: { model: string; prompt: string; size?: string }) =>
    request<ImageGenResult>("/api/image/generate", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  // ── AI Horde（`aihorde/` 前缀模型走同端点异步应答：HTTP 202 {ok, job}） ──
  hordeConfig: () => request<HordeConfig>("/api/image/horde/config"),
  saveHordeKey: (apiKey: string) =>
    request<HordeConfig>("/api/image/horde/config", {
      method: "POST",
      body: JSON.stringify({ apiKey }),
    }),
  // ── Hexide 直连生图（密钥托管在平台，直连 gateway.hexide.fun） ──
  hexideConfig: () => request<HordeConfig>("/api/image/hexide/config"),
  saveHexideKey: (apiKey: string) =>
    request<HordeConfig>("/api/image/hexide/config", {
      method: "POST",
      body: JSON.stringify({ apiKey }),
    }),
  /** Horde 提交：走 `/api/image/generate`，202 应答里带任务快照，这里拆出 job。 */
  createHordeJob: async (input: { model: string; prompt: string; size?: string }) => {
    const payload = await request<{ ok: boolean; job: HordeJobSnapshot }>("/api/image/generate", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return payload.job;
  },
  hordeJob: async (id: string) => {
    const payload = await request<{ job: HordeJobSnapshot }>(
      `/api/image/jobs/${encodeURIComponent(id)}`,
    );
    return payload.job;
  },
  /** 取消 Horde 任务，返回取消后的快照。 */
  cancelHordeJob: async (id: string) => {
    const payload = await request<{ job: HordeJobSnapshot }>(
      `/api/image/jobs/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    return payload.job;
  },
  configureTravelSchedule: (input: { enabled?: boolean; times?: string[] }) =>
    request<Record<string, unknown>>("/api/agent2api/travel-schedule", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  runTravelSchedule: () =>
    request<Record<string, unknown>>("/api/agent2api/travel-schedule/run", { method: "POST" }),
  checkinAgent2ApiAccount: (id: string) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(id)}/checkin`, { method: "POST" }),
  checkinAllAgent2Api: () =>
    request<Record<string, unknown>>("/api/agent2api/checkin", { method: "POST", body: "{}" }),
  refreshAgent2ApiAccount: (id: string) =>
    request<Record<string, unknown>>(`/api/agent2api/accounts/${encodeURIComponent(id)}/refresh`, { method: "POST" }),
  refreshAllAgent2ApiAccounts: () =>
    request<Record<string, unknown>>("/api/agent2api/usage/refresh", { method: "POST" }),

  checkinCenter: () => request<CheckinCenter>("/api/agent2api/checkin-center"),
  checkinRecords: (params: {
    limit?: number;
    offset?: number;
    outcome?: string;
    kind?: string;
    provider?: string;
    keyword?: string;
    start?: number;
    end?: number;
  } = {}) => {
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    if (params.outcome) query.set("outcome", params.outcome);
    if (params.kind) query.set("kind", params.kind);
    if (params.provider) query.set("provider", params.provider);
    if (params.keyword) query.set("keyword", params.keyword);
    if (params.start !== undefined) query.set("start", String(params.start));
    if (params.end !== undefined) query.set("end", String(params.end));
    const suffix = query.toString();
    return request<{ records: CheckinRecordItem[]; total: number }>(
      `/api/agent2api/checkin-records${suffix ? `?${suffix}` : ""}`,
    );
  },

  checkinSchedules: () => request<CheckinState>("/api/agent2api/checkin-schedules"),
  saveCheckinSchedule: (input: {
    id?: string;
    label?: string;
    enabled?: boolean;
    time?: string;
    providers?: string[];
  }) =>
    request<CheckinState>("/api/agent2api/checkin-schedules", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteCheckinSchedule: (id: string) =>
    request<Record<string, unknown>>(`/api/agent2api/checkin-schedules/${encodeURIComponent(id)}/delete`, {
      method: "POST",
    }),
  runCheckinSchedule: (id: string) =>
    request<Record<string, unknown>>(`/api/agent2api/checkin-schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    }),
  setAutoCheckin: (enabled: boolean) =>
    request<CheckinState>("/api/agent2api/auto-checkin", {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  runAutoCheckin: () =>
    request<Record<string, unknown>>("/api/agent2api/auto-checkin/run", { method: "POST" }),

  agent2apiPlugins: () => request<Agent2ApiPluginsResponse>("/api/agent2api/plugins"),
  agent2apiPluginRelease: () => request<Agent2ApiReleaseResponse>("/api/agent2api/plugins/release"),
  agent2apiPluginProgress: () =>
    request<{ operation: Agent2ApiPluginOperation | null }>("/api/agent2api/plugins/progress"),
  installAgent2ApiPlugin: (id: string) =>
    request<Record<string, unknown>>("/api/agent2api/plugins/install", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  updateAgent2ApiPlugin: (id?: string) =>
    request<Record<string, unknown>>("/api/agent2api/plugins/update", {
      method: "POST",
      body: JSON.stringify(id ? { id } : {}),
    }),
  uninstallAgent2ApiPlugin: (id: string) =>
    request<Record<string, unknown>>("/api/agent2api/plugins/uninstall", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  enableAgent2ApiPlugin: (id: string, enabled: boolean) =>
    request<Record<string, unknown>>("/api/agent2api/plugins/enable", {
      method: "POST",
      body: JSON.stringify({ id, enabled }),
    }),

  magpieState: () => request<MagpieState>("/api/magpie/state"),
  magpieProfile: (action: "save" | "use" | "delete" | "rename", body: Record<string, unknown>) =>
    request<Record<string, unknown>>(`/api/magpie/profiles/${action}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  magpieProviders: () => request<MagpieProvidersResponse>("/api/magpie/providers"),
  saveMagpieProvider: (body: Record<string, unknown>) =>
    request<Record<string, unknown>>("/api/magpie/providers", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteMagpieProvider: (id: string) =>
    request<Record<string, unknown>>("/api/magpie/providers/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  magpieGroups: () => request<MagpieGroupsResponse>("/api/magpie/groups"),
  saveMagpieGroup: (body: Record<string, unknown>) =>
    request<Record<string, unknown>>("/api/magpie/groups", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteMagpieGroup: (id: string) =>
    request<Record<string, unknown>>("/api/magpie/groups/delete", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),
  setMagpieAgent: (agent: string, field: string, value: unknown) =>
    request<Record<string, unknown>>("/api/magpie/agents/set", {
      method: "POST",
      body: JSON.stringify({ agent, field, value }),
    }),
  rescanMagpieAgents: () => request<Record<string, unknown>>("/api/magpie/agents/rescan", { method: "POST" }),
  refreshMagpieQuotas: (input: { provider?: string; user?: string } = {}) =>
    request<Record<string, unknown>>("/api/magpie/quotas/refresh", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  gatewayDebug: () =>
    request<{ settings: GatewayDebugSettings; entries: GatewayDebugListItem[] }>("/api/gateway-debug"),
  setGatewayDebug: (settings: Partial<GatewayDebugSettings>) =>
    request<{ settings: GatewayDebugSettings }>("/api/gateway-debug", {
      method: "PATCH",
      body: JSON.stringify(settings),
    }),
  gatewayDebugEntry: (id: number) => request<{ entry: GatewayDebugEntry }>(`/api/gateway-debug/${id}`),
  clearGatewayDebug: () => request<{ ok: boolean }>("/api/gateway-debug", { method: "DELETE" }),

  // ── 工作看板 ────────────────────────────────────────────────────────────
  /** 账号×模型供给看板快照。 */
  workBoardHistory: (params: {
    grain: WorkBoardHistoryGrain;
    from?: string;
    to?: string;
    engine?: "all" | WorkBoardEngine;
    model?: string;
    signal?: AbortSignal;
  }) => {
    const query = new URLSearchParams({ grain: params.grain });
    if (params.from) query.set("from", params.from);
    if (params.to) query.set("to", params.to);
    if (params.engine) query.set("engine", params.engine);
    if (params.model) query.set("model", params.model);
    return request<WorkBoardHistory>(`/api/workboard/history?${query.toString()}`, params.signal ? { signal: params.signal } : {});
  },
  workBoard: (params: {
    hours?: WorkBoardWindow;
    engine?: "all" | WorkBoardEngine;
    accountId?: string;
    model?: string;
    status?: WorkBoardStatusFilter;
    limit?: number;
    offset?: number;
    /** 取消过期的筛选请求（由 LatestRequestGate 管理）。 */
    signal?: AbortSignal;
  } = {}) => {
    const query = new URLSearchParams();
    if (params.hours !== undefined) query.set("hours", String(params.hours));
    if (params.engine) query.set("engine", params.engine);
    if (params.accountId) query.set("accountId", params.accountId);
    if (params.model) query.set("model", params.model);
    if (params.status) query.set("status", params.status);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    const suffix = query.toString();
    return request<WorkBoardSnapshot>(`/api/workboard${suffix ? `?${suffix}` : ""}`, {
      ...(params.signal ? { signal: params.signal } : {}),
    });
  },
  /** 手动添加网关模型时可选的账号目录。 */
  workBoardCatalog: (signal?: AbortSignal, refresh = false) =>
    request<WorkBoardCatalog>(`/api/workboard/catalog${refresh ? "?refresh=1" : ""}`, signal ? { signal } : {}),
  /** 手动添加网关模型（服务端校验账号/模型可供给关系）。 */
  createWorkBoardGatewayModel: (input: WorkBoardGatewayCreateInput) =>
    request<WorkBoardGatewayCreateResult>("/api/workboard/gateway-models", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // ── Gush Studio app-server 托管 ────────────────────────────────────────
  gushStatus: () => request<GushStatus>("/api/gush/status"),
  gushCreateSession: (input: { title?: string; cwd?: string; model?: string }) => request<GushSessionSummary>("/api/gush/sessions", { method: "POST", body: JSON.stringify(input) }),
  gushEvents: (id: string, after = 0) => request<{ events: GushSessionEvent[]; lastSeq: number }>(`/api/gush/sessions/${encodeURIComponent(id)}/events?after=${after}`),
  gushPrompt: (id: string, text: string) => request<{ turn: { threadId: string; turnId: string; status: string; text: string; error?: string }; events: GushSessionEvent[] }>(`/api/gush/sessions/${encodeURIComponent(id)}/prompt`, { method: "POST", body: JSON.stringify({ text }) }),
  gushCancel: (id: string) => request<{ ok: true }>(`/api/gush/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" }),
  gushCloseSession: (id: string) => request<{ ok: true }>(`/api/gush/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // ── Phanthy Code ACP 托管 ───────────────────────────────────────────────
  phanthyAcpStatus: () => request<AcpStatus>("/api/phanthy/acp/status"),
  phanthyAcpCreateSession: (input: { title?: string; cwd?: string; approval?: "deny" | "allow" }) =>
    request<AcpSessionSummary>("/api/phanthy/acp/sessions", { method: "POST", body: JSON.stringify(input) }),
  phanthyAcpEvents: (id: string, after = 0) =>
    request<{ events: AcpSessionEvent[]; lastSeq: number }>(`/api/phanthy/acp/sessions/${encodeURIComponent(id)}/events?after=${after}`),
  phanthyAcpPrompt: (id: string, text: string) =>
    request<{ stopReason: string | null; events: AcpSessionEvent[] }>(`/api/phanthy/acp/sessions/${encodeURIComponent(id)}/prompt`, { method: "POST", body: JSON.stringify({ text }) }),
  phanthyAcpCancel: (id: string) =>
    request<{ ok: true }>(`/api/phanthy/acp/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" }),
  phanthyAcpCloseSession: (id: string) =>
    request<{ ok: true }>(`/api/phanthy/acp/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // ── CCode 官方 CLI 托管终端 ────────────────────────────────────────────
  /** 官方 CLI 与托管账号就绪状态 + 当前用户会话列表。 */
  ccodeStatus: () => request<CCodeStatus>("/api/ccode/status"),
  /** 显式连接托管账号（官方 UI 专用；服务端要求空 JSON 对象）。 */
  ccodeConnect: () => request<{ ok: true }>("/api/ccode/connect", { method: "POST", body: "{}" }),
  /** 创建官方 CLI 会话；服务端直接返回会话对象（非 {session} 包装）。 */
  ccodeCreateSession: (input: { title?: string; cols?: number; rows?: number; mode?: "open" | "connect" }) =>
    request<CCodeSessionSummary>("/api/ccode/sessions", { method: "POST", body: JSON.stringify(input) }),
  /** 单次升级票据（30 秒有效，与登录会话绑定），供终端 WebSocket 使用。 */
  ccodeTicket: (id: string) =>
    request<{ ticket: string; expiresAt: number }>(`/api/ccode/sessions/${encodeURIComponent(id)}/ticket`, {
      method: "POST",
      body: "{}",
    }),
  /** 结束运行中的会话（已退出会话为幂等操作）。 */
  ccodeStopSession: (id: string) =>
    request<{ ok: true }>(`/api/ccode/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // ── Phanthy PCL 官方 CLI 终端 ───────────────────────────────────────────
  phanthyCliStatus: () => request<CCodeStatus>("/api/phanthy/cli/status"),
  phanthyCliConnect: () => request<{ ok: true }>("/api/phanthy/cli/connect", { method: "POST", body: "{}" }),
  phanthyCliCreateSession: (input: { title?: string; cols?: number; rows?: number; mode?: "open" | "connect" }) =>
    request<CCodeSessionSummary>("/api/phanthy/cli/sessions", { method: "POST", body: JSON.stringify(input) }),
  phanthyCliTicket: (id: string) => request<{ ticket: string; expiresAt: number }>(`/api/phanthy/cli/sessions/${encodeURIComponent(id)}/ticket`, { method: "POST", body: "{}" }),
  phanthyCliStopSession: (id: string) => request<{ ok: true }>(`/api/phanthy/cli/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // ── PhanthyWork official GUI loopback bridge ───────────────────────────
  phanthyGuiStatus: () => request<PhanthyGuiStatus>("/api/phanthy/gui/status"),
  phanthyGuiModels: () => request<{ models: PhanthyGuiModel[] }>("/api/phanthy/gui/models"),
  phanthyGuiCreateSession: (input: { workDir?: string; workspaceKind?: "space" | "task" }) =>
    request<PhanthyGuiSession>("/api/phanthy/gui/sessions", { method: "POST", body: JSON.stringify(input) }),
  phanthyGuiMessages: (id: string) =>
    request<{ messages: PhanthyGuiMessage[] }>(`/api/phanthy/gui/sessions/${encodeURIComponent(id)}/messages`),
  phanthyGuiTicket: (id: string) =>
    request<{ ticket: string; expiresAt: number }>(`/api/phanthy/gui/sessions/${encodeURIComponent(id)}/ticket`, { method: "POST", body: "{}" }),
  phanthyGuiDeleteSession: (id: string) =>
    request<{ ok: true }>(`/api/phanthy/gui/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
