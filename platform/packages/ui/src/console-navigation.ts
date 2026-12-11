export interface NavigationEntry {
  id: string;
  label: string;
  hint: string;
}

export function filterNavigationPages<T extends NavigationEntry>(pages: readonly T[], query: string): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...pages];
  return pages.filter((page) => `${page.label} ${page.hint} ${page.id}`.toLocaleLowerCase().includes(needle));
}

export function rememberRecentPage<T extends string>(recent: readonly T[], page: T, limit = 4): T[] {
  const max = Math.max(0, Math.floor(limit));
  if (max === 0) return [];
  return [page, ...recent.filter((item) => item !== page)].slice(0, max);
}

export function recentNavigationPages<T extends NavigationEntry>(pages: readonly T[], recent: readonly string[]): T[] {
  const byId = new Map(pages.map((page) => [page.id, page]));
  return recent.flatMap((id) => {
    const page = byId.get(id);
    return page ? [page] : [];
  });
}

/** 命令面板支持的方向键；其余按键交给浏览器/输入法。 */
export type CommandKey = "ArrowUp" | "ArrowDown" | "Home" | "End";

/**
 * 纯函数版方向键选择：越界夹紧，Home/End 直达两端，空列表恒为 0。
 * 组件里只负责把 keydown 归一成 CommandKey 再做算术。
 */
export function moveCommandSelection(current: number, key: CommandKey, length: number): number {
  if (!Number.isFinite(current) || length <= 0) return 0;
  const base = Math.max(0, Math.min(Math.floor(current), length - 1));
  switch (key) {
    case "ArrowDown":
      return Math.min(base + 1, length - 1);
    case "ArrowUp":
      return Math.max(base - 1, 0);
    case "Home":
      return 0;
    case "End":
      return length - 1;
  }
}

/**
 * 命令面板分区：空查询时给「最近访问」（仅页面 ID，无业务数据），
 * 有查询时只给过滤结果，两个分区不重复出现在同一视图里。
 */
export function commandPaletteSections<T extends NavigationEntry>(
  pages: readonly T[],
  recent: readonly string[],
  query: string,
): { recent: T[]; results: T[] } {
  const needle = query.trim();
  if (needle) return { recent: [], results: filterNavigationPages(pages, needle) };
  return { recent: recentNavigationPages(pages, recent).slice(0, 4), results: filterNavigationPages(pages, "") };
}

/**
 * 统一 listbox 条目：最近访问在前、过滤结果在后，按 id 去重不重复。
 * 空查询时 recent 已在前，results 里同 id 的会被丢掉。
 */
export function mergeCommandItems<T extends NavigationEntry>(
  recent: readonly T[],
  results: readonly T[],
): T[] {
  const seen = new Set(recent.map((page) => page.id));
  return [...recent, ...results.filter((page) => !seen.has(page.id))];
}
