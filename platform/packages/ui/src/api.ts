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
}

export interface AihotSnapshot {
  items: AihotDeal[];
  syncedAt: number | null;
}

/** 引擎支持的 provider 及其接入方式。 */
export interface OnboardCapability {
  providerId: string;
  label: string;
  mode: "oauth" | "token";
  count: number;
}

export interface OnboardStart {
  mode: "oauth" | "token";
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

export interface RoutingPolicyModel {
  model: string;
  strategy: "order" | "rotate";
  providers: string[];
  excluded: number;
  expiring: number;
}

export interface RoutingPolicySnapshot {
  enabled: boolean;
  expiryDays: number;
  intervalMs: number;
  mode: "expiry" | "spread" | "idle" | "error";
  running: boolean;
  lastRunAt: number | null;
  lastError: string | null;
  updatedAt: number | null;
  expiring: Array<{ id: string; name: string; provider: string; expiresAt: number }>;
  models: RoutingPolicyModel[];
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

export const api = {
  login: (token: string) => request<{ ok: boolean }>("/api/login", { method: "POST", body: JSON.stringify({ token }) }),
  logout: () => request<{ ok: boolean }>("/api/logout", { method: "POST" }),
  session: () => request<{ authenticated: boolean; via?: string; engines?: EngineStatus[] }>("/api/session"),
  status: () => request<StatusResponse>("/api/status"),
  accounts: () => request<{ accounts: AccountRecord[] }>("/api/accounts"),
  quotas: () => request<{ magpie: QuotaSnapshot | null; agent2api: QuotaSnapshot | null }>("/api/quotas"),
  usage: () => request<{ daily: UsageDay[]; summaries: Record<string, unknown> }>("/api/usage"),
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
  recommendations: () => request<RecommendationsSnapshot>("/api/recommendations"),
  refreshRecommendations: () =>
    request<RecommendationsSnapshot>("/api/recommendations/refresh", { method: "POST" }),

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
  benefits: () => request<BenefitsSnapshot>("/api/benefits"),
  refreshBenefits: () =>
    request<{ ok: boolean; count: number; syncedAt: number | null }>("/api/benefits/refresh", { method: "POST" }),
  connectBenefit: (input: { slug: string; token: string; name?: string }) =>
    request<{
      mode: "native" | "custom" | "custom-existing";
      provider: string;
      models?: number;
      result: Record<string, unknown>;
    }>("/api/benefits/connect", { method: "POST", body: JSON.stringify(input) }),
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
  refreshAihotDeals: () =>
    request<{ ok: boolean; count: number; syncedAt: number | null }>("/api/aihot/deals/refresh", { method: "POST" }),
  onboardCapabilities: () => request<{ capabilities: OnboardCapability[] }>("/api/onboard/capabilities"),
  onboardStart: (provider: string) =>
    request<OnboardStart>("/api/onboard/start", { method: "POST", body: JSON.stringify({ provider }) }),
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
    ),  configureTravelSchedule: (input: { enabled?: boolean; times?: string[] }) =>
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
};
