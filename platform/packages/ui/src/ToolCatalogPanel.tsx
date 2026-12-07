import { useEffect, useMemo, useRef, useState } from "react";
import {
  TOOL_ACCESS_LABELS,
  TOOL_CATALOG,
  TOOL_CATALOG_SOURCE,
  TOOL_CATEGORIES,
  TOOL_FAVORITES_KEY,
  TOOL_RUNTIME_LABELS,
  filterTools,
  parseToolFavorites,
  toolCaveat,
  toolCategoryLabel,
  toolHash,
  toolIdFromHash,
  toggleToolFavorite,
  type ToolAccess,
  type ToolCategory,
  type ToolRuntime,
  type ToolSort,
} from "./tool-catalog.js";
import ToolLogo from "./ToolLogo.js";
import "./tool-catalog.css";

const runtimeOptions: Array<{ id: ToolRuntime | "all"; label: string }> = [
  { id: "all", label: "全部运行方式" },
  ...Object.entries(TOOL_RUNTIME_LABELS).map(([id, label]) => ({ id: id as ToolRuntime, label })),
];
const accessOptions: Array<{ id: ToolAccess | "all"; label: string }> = [
  { id: "all", label: "全部方案" },
  ...Object.entries(TOOL_ACCESS_LABELS).map(([id, label]) => ({ id: id as ToolAccess, label })),
];

function readFavorites(): string[] {
  try {
    return parseToolFavorites(window.localStorage.getItem(TOOL_FAVORITES_KEY));
  } catch {
    return [];
  }
}

export default function ToolCatalogPanel() {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ToolCategory | "all">("all");
  const [runtime, setRuntime] = useState<ToolRuntime | "all">("all");
  const [access, setAccess] = useState<ToolAccess | "all">("all");
  const [sort, setSort] = useState<ToolSort>("curated");
  const [favorites, setFavorites] = useState(readFavorites);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [selectedId, setSelectedId] = useState(() => toolIdFromHash(window.location.hash));
  const [copied, setCopied] = useState(false);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const selected = TOOL_CATALOG.find((tool) => tool.id === selectedId) ?? null;
  const results = useMemo(() => filterTools(TOOL_CATALOG, { query, category, runtime, access, favoritesOnly, favorites, sort }), [query, category, runtime, access, favoritesOnly, favorites, sort]);
  const categoryCounts = useMemo(() => TOOL_CATALOG.reduce<Record<string, number>>((counts, tool) => ({ ...counts, [tool.category]: (counts[tool.category] ?? 0) + 1 }), {}), []);

  useEffect(() => {
    try {
      window.localStorage.setItem(TOOL_FAVORITES_KEY, JSON.stringify(favorites));
    } catch {
      // Favorites remain usable for this session if storage is unavailable.
    }
  }, [favorites]);

  useEffect(() => {
    const syncSelection = () => setSelectedId(toolIdFromHash(window.location.hash));
    window.addEventListener("hashchange", syncSelection);
    return () => window.removeEventListener("hashchange", syncSelection);
  }, []);

  useEffect(() => {
    setCopied(false);
    if (selectedId) {
      detailHeading.current?.focus({ preventScroll: true });
      if (window.matchMedia("(max-width: 1180px)").matches) {
        detailHeading.current?.closest("aside")?.scrollIntoView({ block: "start" });
      } else {
        detailHeading.current?.scrollIntoView({ block: "nearest" });
      }
    }
  }, [selectedId]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const selectTool = (id: string | null) => {
    setSelectedId(id);
    window.history.replaceState(null, "", toolHash(id ?? undefined));
    if (!id && returnFocus.current?.isConnected) returnFocus.current.focus();
  };

  const shareTool = async () => {
    const url = new URL(toolHash(selected?.id), window.location.href).toString();
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      window.prompt("复制工具链接：", url);
    }
  };

  return (
    <section className="tool-catalog stack" aria-label="免费 AI 工具目录">
      <div className="tool-catalog-hero">
        <div className="tool-catalog-intro">
          <div className="tool-catalog-eyebrow">TOOL DIRECTORY <span>·</span> INDEPENDENT INDEX</div>
          <h2>找到适合你的 AI 工具</h2>
          <p>按用途和运行方式探索精选工具。免费方案与许可可能变化，使用前请查看官方说明。</p>
        </div>
        <div className="tool-catalog-count"><strong>{TOOL_CATALOG.length}</strong><span>个工具条目</span></div>
      </div>

      <div className="tool-catalog-controls panel">
        <label className="tool-search">
          <span aria-hidden="true" className="tool-search-icon"><svg viewBox="0 0 24 24" fill="none"><circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 4.5 4.5"/></svg></span>
          <span className="sr-only">搜索工具</span>
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索工具名称、用途或标签…" />
          {query ? <button className="tool-clear" type="button" onClick={() => setQuery("")} aria-label="清除搜索">清除</button> : null}
        </label>
        <label className="tool-select"><span>运行方式</span><select value={runtime} onChange={(event) => setRuntime(event.target.value as ToolRuntime | "all")}>{runtimeOptions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <label className="tool-select"><span>免费方案</span><select value={access} onChange={(event) => setAccess(event.target.value as ToolAccess | "all")}>{accessOptions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <label className="tool-select tool-sort"><span>排序</span><select value={sort} onChange={(event) => setSort(event.target.value as ToolSort)}><option value="curated">精选顺序</option><option value="name">名称 A–Z</option><option value="category">按分类</option></select></label>
      </div>

      <div className="tool-catalog-layout">
        <div className="tool-catalog-main">
          <nav className="tool-category-list" aria-label="工具分类">
            <button type="button" className={category === "all" && !favoritesOnly ? "tool-category active" : "tool-category"} onClick={() => { setCategory("all"); setFavoritesOnly(false); }}>全部 <span>{TOOL_CATALOG.length}</span></button>
            {TOOL_CATEGORIES.map((item) => <button type="button" key={item.id} className={category === item.id && !favoritesOnly ? "tool-category active" : "tool-category"} onClick={() => { setCategory(item.id); setFavoritesOnly(false); }}>{item.label} <span>{categoryCounts[item.id] ?? 0}</span></button>)}
            <button type="button" className={favoritesOnly ? "tool-category tool-favorites-filter active" : "tool-category tool-favorites-filter"} onClick={() => { setCategory("all"); setFavoritesOnly((value) => !value); }}>已收藏 <span>{favorites.length}</span></button>
          </nav>
          <div className="tool-results-label" role="status" aria-live="polite"><span>找到 <strong>{results.length}</strong> 个工具</span><span>{category !== "all" ? toolCategoryLabel(category) : favoritesOnly ? "收藏" : "全部分类"}</span></div>
          {results.length ? <div className="tool-grid">
            {results.map((tool) => <article key={tool.id} className={selectedId === tool.id ? "tool-card selected" : "tool-card"}>
              <button type="button" className="tool-card-open" onClick={(event) => { returnFocus.current = event.currentTarget; selectTool(tool.id); }} aria-label={`查看 ${tool.name} 详情`} aria-expanded={selectedId === tool.id} aria-controls="tool-catalog-detail">
                <ToolLogo tool={tool} />
                <span className="tool-card-title"><strong>{tool.name}</strong><span>{toolCategoryLabel(tool.category)}</span></span>
                <span className="tool-card-arrow" aria-hidden="true">↗</span>
                <span className="tool-card-summary">{tool.summary}</span>
                <span className="tool-card-badges"><span className={`tool-tag tool-tag-${tool.runtime}`}>{TOOL_RUNTIME_LABELS[tool.runtime]}</span><span className={`tool-tag tool-tag-${tool.access}`}>{TOOL_ACCESS_LABELS[tool.access]}</span></span>
              </button>
              <button type="button" className={favorites.includes(tool.id) ? "tool-star saved" : "tool-star"} aria-label={favorites.includes(tool.id) ? `取消收藏 ${tool.name}` : `收藏 ${tool.name}`} aria-pressed={favorites.includes(tool.id)} onClick={() => setFavorites((current) => toggleToolFavorite(current, tool.id))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9L12 3Z" /></svg></button>
            </article>)}
          </div> : <div className="tool-empty panel"><span className="tool-empty-mark" aria-hidden="true">⌕</span><strong>没有找到匹配的工具</strong><p>试试其他关键词，或清除部分筛选条件。</p><button type="button" className="secondary" onClick={() => { setQuery(""); setCategory("all"); setRuntime("all"); setAccess("all"); setFavoritesOnly(false); }}>清除筛选</button></div>}
          <p className="tool-source-note">目录灵感来源：<a href={TOOL_CATALOG_SOURCE.url} target="_blank" rel="noreferrer">公开工具目录 ↗</a><span> · 本页面独立整理，非官方关联。</span></p>
        </div>

        <aside id="tool-catalog-detail" className={selected ? "tool-detail is-open" : "tool-detail"} aria-label="工具详情">
          {selected ? <>
            <div className="tool-detail-top"><span>TOOL DETAILS</span><button type="button" className="tool-detail-close" onClick={() => selectTool(null)} aria-label="关闭详情">×</button></div>
            <ToolLogo tool={selected} detail />
            <div className="tool-detail-heading"><h3 ref={detailHeading} tabIndex={-1}>{selected.name}</h3><span>{toolCategoryLabel(selected.category)}</span></div>
            <p className="tool-detail-summary">{selected.summary}</p>
            <div className="tool-detail-tags"><span className={`tool-tag tool-tag-${selected.runtime}`}>{TOOL_RUNTIME_LABELS[selected.runtime]}</span><span className={`tool-tag tool-tag-${selected.access}`}>{TOOL_ACCESS_LABELS[selected.access]}</span></div>
            <div className="tool-detail-section"><h4>开始之前</h4><p>{toolCaveat(selected)}</p></div>
            <div className="tool-detail-section"><h4>标签</h4><div className="tool-detail-tags">{selected.tags.map((tag) => <span className="tool-chip" key={tag}>{tag}</span>)}</div></div>
            <div className="tool-detail-actions"><a className="tool-visit" href={selected.url} target="_blank" rel="noopener noreferrer">访问官方网站 <span aria-hidden="true">↗</span></a><button type="button" className="secondary tool-share" onClick={() => void shareTool()}>{copied ? "已复制链接" : "分享"}</button></div>
            <div className="tool-detail-url">{selected.url.replace(/^https?:\/\//, "")}</div>
          </> : <div className="tool-detail-placeholder"><span aria-hidden="true"><svg viewBox="0 0 56 56" fill="none"><rect x="7" y="7" width="42" height="42" rx="12"/><path d="M19 22h18M19 28h13M19 34h8"/><circle cx="41" cy="38" r="8"/><path d="m47 44 4 4"/></svg></span><strong>选择一个工具</strong><p>查看运行方式、使用提示和官方网站。</p></div>}
        </aside>
      </div>
      <div className="tool-catalog-disclaimer"><span aria-hidden="true">i</span><p><strong>目录信息可能变化</strong> 免费额度、许可、地区可用性与服务条款会调整。此目录不提供第三方服务，也不代表这些工具已接入 Coding Hub。</p></div>
    </section>
  );
}
