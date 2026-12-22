import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import RoutingPolicyPanel from "./RoutingPolicyPanel.js";
import { subscribeVisibleRefresh } from "./visible-refresh.js";
import {
  api,
  type CatalogModel,
  type ModelMapping,
  type RouteRecord,
  type StatusResponse,
} from "./api.js";

/** 每页展示的模型数：目录不再截断前 300 条，改为固定 50 条的分页。 */
export const CATALOG_PAGE_SIZE = 50;

/** 归一化模型的对外名，去掉引擎前缀与符号，便于和绑定别名对齐。 */
export function catalogKey(id: string): string {
  const bare = id.includes("/") ? (id.split("/").pop() ?? id) : id;
  return bare.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * 目录项是否命中搜索词：同时匹配模型 ID 与展示名（原来只匹配 ID）。
 * 搜索词为空时全部命中。
 */
export function matchesCatalogSearch(model: CatalogModel, needle: string): boolean {
  const query = needle.trim().toLowerCase();
  if (!query) return true;
  if (model.id.toLowerCase().includes(query)) return true;
  return Boolean(model.name && model.name.toLowerCase().includes(query));
}

/**
 * 目录项的模型来源筛选：CatalogModel 没有 engine 字段（已求证 api.ts 与
 * 后端 mergedModels），按 ownedBy（上游提供方）匹配，大小写与首尾空白一致。
 */
export function matchesCatalogEngine(model: CatalogModel, engine: string): boolean {
  const wanted = engine.trim().toLowerCase();
  if (!wanted) return true;
  return (model.ownedBy ?? "").trim().toLowerCase() === wanted;
}

/** 筛选后的目录（搜索 + 模型来源），纯函数便于测试。 */
export function filterCatalogModels(
  models: CatalogModel[],
  search: string,
  engine: string,
): CatalogModel[] {
  return models.filter((model) => matchesCatalogSearch(model, search) && matchesCatalogEngine(model, engine));
}

/** 从目录数据派生可选的模型来源选项（trim、大小写不敏感去重、按字母序）。 */
export function catalogEngineOptions(models: CatalogModel[]): string[] {
  // 小写键去重，保留首次出现的原始写法（大小写不一致时以先出现者为准）。
  const firstSeen = new Map<string, string>();
  for (const model of models) {
    const owner = (model.ownedBy ?? "").trim();
    if (!owner) continue;
    const key = owner.toLowerCase();
    if (!firstSeen.has(key)) firstSeen.set(key, owner);
  }
  return [...firstSeen.values()].sort((left, right) => left.localeCompare(right));
}

/** 合法页大小：非法（非有限或非正数）时退回默认 50。 */
function safePageSize(pageSize: number): number {
  return Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : CATALOG_PAGE_SIZE;
}

/** 页码合法化：NaN / 负数 / 无穷 / 非法页大小一律防御，数据收缩时钳制回有效范围。 */
export function clampCatalogPage(page: number, totalItems: number, pageSize: number = CATALOG_PAGE_SIZE): number {
  const size = safePageSize(pageSize);
  const total = Number.isFinite(totalItems) && totalItems > 0 ? Math.floor(totalItems) : 0;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const raw = Number(page);
  const safe = Number.isFinite(raw) ? Math.floor(raw) : 1;
  return Math.min(Math.max(1, safe), totalPages);
}

/** 当前页的模型切片与展示范围（「第 X–Y 条 / 共 Z 条」）。 */
export function paginateCatalog(
  models: CatalogModel[],
  page: number,
  pageSize: number = CATALOG_PAGE_SIZE,
): { rows: CatalogModel[]; page: number; totalPages: number; start: number; end: number } {
  const size = safePageSize(pageSize);
  const totalPages = Math.max(1, Math.ceil(models.length / size));
  const safePage = clampCatalogPage(page, models.length, size);
  const start = (safePage - 1) * size;
  const end = Math.min(models.length, start + size);
  return { rows: models.slice(start, end), page: safePage, totalPages, start, end };
}

/**
 * 网关 API 地址：优先用浏览器当前 origin（status.config.host 常是
 * 0.0.0.0，客户端拿它拼地址无法访问）；origin 为空（SSR / 无 window）时
 * 退回配置里的 host:port。地址本身不含任何 token。
 */
export function gatewayApiAddress(status: StatusResponse, browserOrigin?: string | null): string {
  const origin = typeof browserOrigin === "string" ? browserOrigin.trim() : "";
  if (origin) return `${origin.replace(/\/+$/, "")}/gw/v1`;
  return `http://${status.config.host}:${status.config.port}/gw/v1`;
}

/** 分区滚动参数：尊重系统「减少动态效果」设置。 */
export function sectionScrollOptions(reducedMotion: boolean): { behavior: "auto" | "smooth"; block: "start" } {
  return reducedMotion ? { behavior: "auto", block: "start" } : { behavior: "smooth", block: "start" };
}

export default function GatewayPanel({
  status,
  onChanged,
  catalogRefreshNonce,
}: {
  status: StatusResponse;
  onChanged: () => Promise<void>;
  /** Incremented by the shell's manual refresh button to reload the catalog snapshot. */
  catalogRefreshNonce: number;
}) {
  const [tokens, setTokens] = useState<Array<{ id: string; name: string; kind: string; masked: string; disabled: boolean; createdAt: number }>>([]);
  const [routes, setRoutes] = useState<RouteRecord[]>([]);
  const [models, setModels] = useState<CatalogModel[]>([]);
  const [mappings, setMappings] = useState<ModelMapping[]>([]);
  const [name, setName] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [pattern, setPattern] = useState("pool/*");
  const [engine, setEngine] = useState("agent2api");
  const [targetModel, setTargetModel] = useState("");
  const [search, setSearch] = useState("");
  const [engineFilter, setEngineFilter] = useState("");
  const [page, setPage] = useState(1);
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<{ id: string; ok: boolean } | null>(null);
  const [tokenSubmitting, setTokenSubmitting] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [routeSubmitting, setRouteSubmitting] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // 在途动作锁：useRef 同步防重入，loading 作为可见状态展示。
  const loadInFlight = useRef(false);

  const load = useCallback(async () => {
    if (loadInFlight.current) return;
    loadInFlight.current = true;
    setLoading(true);
    try {
      const [tokenData, routeData, modelData] = await Promise.all([api.tokens(), api.routes(), api.models()]);
      setTokens(tokenData.tokens);
      setRoutes(routeData.routes);
      setModels(modelData.data);
      // 别名/绑定清单只是展示用，取不到不影响目录本身。
      const mappingData = await api.agent2apiModelMappings().catch(() => ({ mappings: [] as ModelMapping[] }));
      setMappings(mappingData.mappings);
      setError(null);
    } catch (e) {
      // 失败不清空旧快照：tokens/routes/models 保持上一次成功值。
      setError(`加载失败：${(e as Error).message}`);
    } finally {
      loadInFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    // 回到页面或每 60 秒补读一次；外层手动刷新信号变化时立即重读目录。
    return subscribeVisibleRefresh(() => load(), { intervalMs: 60_000 });
  }, [catalogRefreshNonce, load]);

  // 变更类操作统一走这里：成功则重载，失败给出可见错误（不产生未处理 rejection）。
  const mutate = useCallback(
    (task: Promise<unknown>) => {
      task.then(load).catch((e) => setError(`操作失败：${(e as Error).message}`));
    },
    [load],
  );

  // 复制反馈：只记录「哪个复制动作、成功还是失败」，绝不把复制内容写进 console 或持久化。
  const copyText = async (id: string, text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState({ id, ok: true });
      return true;
    } catch {
      setCopyState({ id, ok: false });
      return false;
    }
  };

  const createToken = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || tokenSubmitting) return;
    setTokenSubmitting(true);
    setTokenError(null);
    // 重新生成新 Token 时清掉上一轮的复制状态，避免「已复制」误报。
    setCopyState(null);
    try {
      const data = await api.createToken(trimmed);
      setNewToken(data.token);
      setName("");
      try {
        await load();
      } catch (e) {
        // 创建已成功，只是列表没刷出来：明确告知，别暗示 Token 未创建。
        setError(`Token「${trimmed}」已创建，但列表刷新失败：${(e as Error).message}`);
      }
      try {
        await onChanged();
      } catch {
        // 页面级刷新失败不推翻 Token 创建结果。
      }
    } catch (e) {
      setTokenError((e as Error).message);
    } finally {
      setTokenSubmitting(false);
    }
  };

  const addRoute = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedPattern = pattern.trim();
    if (!trimmedPattern || routeSubmitting) return;
    setRouteSubmitting(true);
    setRouteError(null);
    try {
      await api.createRoute({
        pattern: trimmedPattern,
        engine,
        targetModel: targetModel.trim() || null,
      });
      setTargetModel("");
      try {
        await load();
      } catch (e) {
        setError(`规则「${trimmedPattern}」已添加，但列表刷新失败：${(e as Error).message}`);
      }
      try {
        await onChanged();
      } catch {
        // 页面级刷新失败不推翻规则添加结果。
      }
    } catch (e) {
      setRouteError((e as Error).message);
    } finally {
      setRouteSubmitting(false);
    }
  };

  const filteredModels = useMemo(
    () => filterCatalogModels(models, search, engineFilter),
    [models, search, engineFilter],
  );

  // 搜索或模型来源筛选变化后回到第 1 页；数据收缩（刷新后变少）时把页码钳制回有效范围。
  const safePage = useMemo(() => clampCatalogPage(page, filteredModels.length), [page, filteredModels.length]);
  useEffect(() => {
    if (safePage !== page) setPage(safePage);
  }, [safePage, page]);

  const { rows: pageRows, page: shownPage, totalPages, start, end } = useMemo(
    () => paginateCatalog(filteredModels, safePage),
    [filteredModels, safePage],
  );

  // 搜索输入变化时重置页码（保留输入本身）。
  const handleSearch = (value: string) => {
    setSearch(value);
    setPage(1);
  };

  const handleEngineFilter = (value: string) => {
    setEngineFilter(value);
    setPage(1);
  };

  // 对外名 → 绑定固定住的思考挡位（同一模型存在多条绑定时合并展示）。
  const fixedReasoning = useMemo(() => {
    const byName = new Map<string, Set<string>>();
    for (const mapping of mappings) {
      if (!mapping.enabled || !mapping.reasoning) continue;
      const bucket = byName.get(catalogKey(mapping.alias)) ?? new Set<string>();
      bucket.add(mapping.reasoning);
      byName.set(catalogKey(mapping.alias), bucket);
    }
    return byName;
  }, [mappings]);

  // 上游（WorkBuddy、Trae…）新增模型时引擎会自动拉取；这里提供一次手动实拉，
  // 免得用户等下一轮轮询。刷新后立刻重载目录，新模型当场可见。
  const syncModels = async () => {
    if (loadInFlight.current) return;
    setSyncing(true);
    setError(null);
    setSyncNotice(null);
    try {
      const result = await api.refreshAgent2ApiModels();
      await load();
      setSyncNotice(
        `同步完成：刷新 ${result.refreshed} 家、跳过 ${result.skipped} 家、失败 ${result.failed} 家；当前目录 ${result.total} 个模型。`,
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };

  // 分区导航：button + scrollIntoView，不写 hash（App 用 hash 路由，#gateway-*
  // 会被解析成未知页面跳 overview）；滚动后聚焦目标区，兼顾键盘可达。
  const scrollToSection = (sectionId: string) => {
    const section = document.getElementById(sectionId);
    if (!section) return;
    const reducedMotion =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    section.scrollIntoView(sectionScrollOptions(reducedMotion));
    section.focus({ preventScroll: true });
  };

  const engineOptions = useMemo(() => catalogEngineOptions(models), [models]);
  const browserOrigin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : null;
  const apiAddress = gatewayApiAddress(status, browserOrigin);
  const copyLabel = (id: string) => (copyState && copyState.id === id ? (copyState.ok ? "已复制" : "复制失败") : "复制");
  const firstLoadPending = loading && tokens.length === 0 && routes.length === 0 && models.length === 0;

  return (
    <section className="stack">
      <nav className="gateway-sections" aria-label="网关分区导航">
        <button type="button" onClick={() => scrollToSection("gateway-tokens")}>
          客户端 Token
        </button>
        <button type="button" onClick={() => scrollToSection("gateway-routes")}>
          模型路由
        </button>
        <button type="button" onClick={() => scrollToSection("gateway-catalog")}>
          模型目录
        </button>
      </nav>

      <div className="panel" id="gateway-tokens" tabIndex={-1}>
        <h3>客户端 Token</h3>
        <p className="muted small">
          客户端用 <code>Authorization: Bearer &lt;token&gt;</code> 调用 <code>http://{status.config.host}:{status.config.port}/gw/v1/*</code>。
        </p>
        <form className="gateway-form row" onSubmit={createToken}>
          <label className="field">
            <span className="field-label">Token 名称</span>
            <input
              id="gateway-token-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：claude-code-办公室"
              disabled={tokenSubmitting}
            />
          </label>
          <button type="submit" disabled={tokenSubmitting || !name.trim()}>
            {tokenSubmitting ? "创建中…" : "创建 Token"}
          </button>
        </form>
        {tokenError ? <p className="error-text small">{tokenError}</p> : null}
        {newToken ? (
          <div className="notice">
            <div>新 Token 只显示这一次，请立即保存：</div>
            <input className="secret" readOnly value={newToken} onFocus={(event) => event.currentTarget.select()} aria-label="新 Token 明文" />
            <button className="link" aria-label="复制新 Token" onClick={() => void copyText("new-token", newToken)}>
              {copyLabel("new-token")}
            </button>
            {copyState && copyState.id === "new-token" && !copyState.ok ? (
              <p className="error-text small" role="status">
                复制失败，请手动选中文本复制。
              </p>
            ) : null}
          </div>
        ) : null}
        {firstLoadPending ? (
          <p className="muted">加载中…</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>类型</th>
                  <th>创建时间</th>
                  <th>状态</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tokens.map((token) => (
                  <tr key={token.id}>
                    <td>{token.name}</td>
                    <td>{token.kind}</td>
                    <td>{new Date(token.createdAt).toLocaleString()}</td>
                    <td>{token.disabled ? "已停用" : "可用"}</td>
                    <td className="right">
                      {token.kind !== "admin" ? (
                        <>
                          <button
                            className="secondary small"
                            onClick={() => mutate(api.patchToken(token.id, !token.disabled))}
                          >
                            {token.disabled ? "启用" : "停用"}
                          </button>
                          <button
                            className="danger small"
                            onClick={() => {
                              if (!window.confirm(`确认删除客户端 Token「${token.name}」（${token.id}）？删除后使用该 Token 的客户端将立即失效。`)) return;
                              mutate(api.deleteToken(token.id));
                            }}
                          >
                            删除
                          </button>
                        </>
                      ) : (
                        <span className="muted small">管理员凭证</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <RoutingPolicyPanel />

      <div className="panel" id="gateway-routes" tabIndex={-1}>
        <h3>模型路由</h3>
        <p className="muted small">
          默认引擎 <strong>{status.defaultEngine}</strong>。规则按优先级匹配，支持 <code>pool/*</code>、<code>magpie/*</code> 或精确模型名。
          前缀约定：<code>pool/</code> 强制 Agent2API，<code>magpie/</code> 强制 Magpie。
        </p>
        <form className="gateway-form row wrap" onSubmit={addRoute}>
          <label className="field">
            <span className="field-label">模型模式</span>
            <input
              id="gateway-route-pattern"
              value={pattern}
              onChange={(event) => setPattern(event.target.value)}
              placeholder="模型模式，例如 pool/*"
              disabled={routeSubmitting}
            />
          </label>
          <label className="field">
            <span className="field-label">引擎</span>
            <select
              id="gateway-route-engine"
              value={engine}
              onChange={(event) => setEngine(event.target.value)}
              disabled={routeSubmitting}
            >
              <option value="agent2api">Agent2API</option>
              <option value="magpie">Magpie</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">目标模型</span>
            <input
              id="gateway-route-target"
              value={targetModel}
              onChange={(event) => setTargetModel(event.target.value)}
              placeholder="目标模型（可空）"
              disabled={routeSubmitting}
            />
          </label>
          <button type="submit" disabled={routeSubmitting || !pattern.trim()}>
            {routeSubmitting ? "添加中…" : "添加规则"}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={routeSubmitting}
            onClick={() => mutate(api.setDefaultEngine(engine))}
          >
            设为默认
          </button>
        </form>
        {routeError ? <p className="error-text small">{routeError}</p> : null}
        {firstLoadPending ? (
          <p className="muted">加载中…</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>模式</th>
                  <th>引擎</th>
                  <th>目标模型</th>
                  <th>优先级</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {routes.map((route) => (
                  <tr key={route.id}>
                    <td className="mono">{route.pattern}</td>
                    <td>{route.engine}</td>
                    <td className="mono">{route.targetModel ?? "—"}</td>
                    <td>{route.priority}</td>
                    <td className="right">
                      <button
                        className="danger small"
                        onClick={() => {
                          if (!window.confirm(`确认删除模型路由「${route.pattern}」（id ${route.id}，引擎 ${route.engine}）？`)) return;
                          mutate(api.deleteRoute(route.id));
                        }}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel" id="gateway-catalog" tabIndex={-1}>
        <div className="panel-head">
          <div>
            <h3>模型目录（{models.length}）</h3>
            <p className="muted small">
              上游新增模型由引擎自动同步（WorkBuddy 等约每分钟一轮）；点「立即同步」可当场实拉一次。被引擎禁用的模型不会出现在这里。
            </p>
          </div>
          <div className="row">
            <label className="field">
              <span className="field-label">筛选模型</span>
              <input
                id="gateway-catalog-search"
                value={search}
                onChange={(event) => handleSearch(event.target.value)}
                placeholder="筛选模型 ID / 名称…"
              />
            </label>
            <label className="field">
              <span className="field-label">模型来源</span>
              <select id="gateway-catalog-engine" value={engineFilter} onChange={(event) => handleEngineFilter(event.target.value)}>
                <option value="">全部模型来源</option>
                {engineOptions.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>
            <button className="secondary" disabled={syncing || loadInFlight.current} onClick={() => void syncModels()}>
              {syncing ? "同步中…" : "立即同步上游目录"}
            </button>
          </div>
        </div>
        {syncNotice ? <p className="notice">{syncNotice}</p> : null}
        <div className="model-grid gateway-model-grid">
          {pageRows.map((model) => {
            const fixed = fixedReasoning.get(catalogKey(model.id));
            const fixedText = fixed ? [...fixed].join(" / ") : null;
            const levels = model.reasoningLevels?.length ? model.reasoningLevels.join(" / ") : null;
            // Only label non-chat classes: a "CHAT" badge on 1000 rows is noise.
            const mediaKind = model.kind && model.kind !== "chat" ? model.kind : null;
            const outputs = mediaKind && model.outputModalities?.length ? model.outputModalities.join(" / ") : null;
            return (
              <div className="model" key={model.id}>
                <span className="mono">{model.id}</span>
                {model.name ? <small className="muted">{model.name}</small> : null}
                {mediaKind ? <span className="badge media">{mediaKind}</span> : null}
                {model.supportsImageGeneration && !model.supportsImageEditing ? (
                  <span className="badge">生图</span>
                ) : null}
                {model.supportsImageEditing ? <span className="badge">改图</span> : null}
                {outputs ? <small className="muted">输出 {outputs}</small> : null}
                {fixedText ? <span className="badge running">固定 {fixedText}</span> : null}
                {!fixedText && levels ? <span className="badge">可选 {levels}</span> : null}
                <button className="link small" aria-label={`复制模型 ID：${model.id}`} onClick={() => void copyText(`model:${model.id}`, model.id)}>
                  {copyLabel(`model:${model.id}`)}
                </button>
              </div>
            );
          })}
        </div>
        {firstLoadPending ? (
          <p className="muted">加载中…</p>
        ) : error && models.length === 0 ? (
          <p className="error-text">目录加载失败，请点下方「重试」。</p>
        ) : filteredModels.length === 0 ? (
          <p className="muted">
            {models.length === 0
              ? "模型目录为空：账号页开启了「托管目录」时，这里只列出账号页已发布的模型，还没发布任何模型就是空的；没开启时引擎运行后会从两侧合并。"
              : "没有匹配筛选条件的模型。"}
          </p>
        ) : (
          <div className="catalog-pager">
            <span className="muted small">
              第 {start + 1}–{end} 条 / 共 {filteredModels.length} 条 · 第 {shownPage}/{totalPages} 页
            </span>
            <div className="row">
              <button className="secondary small" disabled={shownPage <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>
                上一页
              </button>
              <span className="small">第 {shownPage} / {totalPages} 页</span>
              <button className="secondary small" disabled={shownPage >= totalPages} onClick={() => setPage((current) => Math.min(totalPages, current + 1))}>
                下一页
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="panel">
        <h3>网关接入地址</h3>
        <p className="muted small">客户端把 base URL 指向该地址，路径后接 <code>/chat/completions</code> 等（地址本身不含任何 Token）。</p>
        <label className="field">
          <span className="field-label">网关 API 地址</span>
          <input className="secret" readOnly value={apiAddress} onFocus={(event) => event.currentTarget.select()} aria-label="网关 API 地址" />
        </label>
        <button className="link" aria-label="复制网关 API 地址" onClick={() => void copyText("api-address", apiAddress)}>
          {copyLabel("api-address")}
        </button>
      </div>
      {error ? (
        <div className="panel">
          <p className="error-text">{error}</p>
          <button className="secondary small" onClick={() => void load()}>
            重试
          </button>
        </div>
      ) : null}
    </section>
  );
}
