import { useEffect, useMemo, useRef, useState } from "react";
import Icon, { type IconName } from "./Icon.js";
import {
  commandPaletteSections,
  mergeCommandItems,
  moveCommandSelection,
  type CommandKey,
  type NavigationEntry,
} from "./console-navigation.js";

/**
 * 控制台导航：移动端分组 dialog 导航 + Ctrl/Meta K 命令面板。
 * 纯展示与键盘交互组件，页面清单与状态都由 App 持有。
 */

export interface ConsoleNavigationProps<T extends NavigationEntry> {
  pages: T[];
  groups: Array<{ label: string; pages: T['id'][] }>;
  page: T['id'];
  recentPages: T['id'][];
  mobileNavOpen: boolean;
  onOpenMobileNav: () => void;
  onCloseMobileNav: () => void;
  commandOpen: boolean;
  onCloseCommand: () => void;
  onNavigate: (page: T['id']) => void;
  /** 仅刷新控制面状态（api.status），不碰上游、不重载应用。 */
  onRefreshStatus: () => void;
  refreshing: boolean;
}

export default function ConsoleNavigation<T extends NavigationEntry>(
  props: ConsoleNavigationProps<T>,
) {
  return (
    <>
      <button
        type="button"
        className="console-mobile-menu"
        onClick={props.onOpenMobileNav}
        aria-label="打开导航菜单"
        aria-controls="console-mobile-nav"
        aria-expanded={props.mobileNavOpen}
      >
        <svg className="console-mobile-menu-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true" focusable="false">
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>
      <ConsoleMobileNav {...props} />
      <ConsoleCommandPalette {...props} />
    </>
  );
}

/** 移动端分组导航：原生 dialog showModal，遮罩/Escape 关闭，焦点自动归还。 */
function ConsoleMobileNav<T extends NavigationEntry>(props: ConsoleNavigationProps<T>) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (props.mobileNavOpen && !dialog.open) {
      dialog.showModal();
    } else if (!props.mobileNavOpen && dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [props.mobileNavOpen]);

  const close = () => props.onCloseMobileNav();

  return (
    <dialog
      ref={dialogRef}
      id="console-mobile-nav"
      className="console-mobile-nav"
      aria-label="控制台导航菜单"
      onCancel={() => close()}
      onClose={() => close()}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <nav className="console-mobile-nav-panel" aria-label="主导航">
        <div className="console-mobile-nav-head">
          <strong>Coding Hub</strong>
          <button type="button" className="link" onClick={close}>
            关闭
          </button>
        </div>
        {props.groups.map((group) => (
          <div className="nav-group" key={group.label}>
            <div className="nav-group-label">{group.label}</div>
            {group.pages.map((pageId) => {
              const item = props.pages.find((candidate) => candidate.id === pageId);
              if (!item) return null;
              return (
                <button
                  key={item.id}
                  className={props.page === item.id ? "nav active" : "nav"}
                  aria-current={props.page === item.id ? "page" : undefined}
                  onClick={() => {
                    close();
                    props.onNavigate(item.id);
                  }}
                  title={item.hint}
                >
                  <span className="nav-icon"><Icon name={item.id as IconName} /></span>
                  <span className="nav-label">{item.label}</span>
                  {props.page === item.id ? <span className="nav-current" aria-hidden="true" /> : null}
                </button>
              );
            })}
          </div>
        ))}
      </nav>
    </dialog>
  );
}

/** Ctrl/Meta K 命令面板：原生 dialog，combo box/listbox 语义，方向键与 IME 安全。 */
function ConsoleCommandPalette<T extends NavigationEntry>(props: ConsoleNavigationProps<T>) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = "console-command-listbox";

  const { recent, results } = useMemo(
    () => commandPaletteSections(props.pages, props.recentPages, query),
    [props.pages, props.recentPages, query],
  );
  // 统一 listbox：最近访问 + 过滤结果合并为一个列表，不重复、不分叉。
  const items = useMemo(() => mergeCommandItems(recent, results), [recent, results]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (props.commandOpen && !dialog.open) {
      setQuery("");
      setSelected(0);
      dialog.showModal();
      inputRef.current?.focus();
    } else if (!props.commandOpen && dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [props.commandOpen]);

  // 选中项滚动进可视区（键盘长列表时必做）。
  useEffect(() => {
    optionRefs.current[selected]?.scrollIntoView({ block: "nearest" });
  }, [selected, items.length]);

  useEffect(() => {
    setSelected((index) => Math.min(index, Math.max(items.length - 1, 0)));
  }, [items.length]);

  const choose = (pageId: T['id']) => {
    if (!pageId) return;
    props.onCloseCommand();
    props.onNavigate(pageId);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // IME 组字过程中不执行任何导航键，避免拼音确认被当成 Enter。
    if ((event.nativeEvent as KeyboardEvent).isComposing || event.keyCode === 229) return;
    const key: CommandKey | null =
      event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End"
        ? event.key
        : null;
    if (key) {
      event.preventDefault();
      setSelected((index) => moveCommandSelection(index, key, items.length));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = items[selected]?.id;
      if (target) choose(target);
    }
  };

  const optionId = (index: number) => `console-command-option-${index}`;

  return (
    <dialog
      ref={dialogRef}
      className="command-palette-dialog"
      aria-label="快速跳转"
      onCancel={props.onCloseCommand}
      onClose={props.onCloseCommand}
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onCloseCommand();
      }}
    >
      <div className="command-palette">
        <div className="command-search-row">
          <label className="console-command-label" htmlFor="console-command-search">
            搜索页面
          </label>
          <span className="command-search-icon" aria-hidden="true">⌕</span>
          <input
            ref={inputRef}
            id="console-command-search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
            onKeyDown={onKeyDown}
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={items.length ? optionId(selected) : undefined}
            aria-autocomplete="list"
            aria-describedby="console-command-hint"
            placeholder="跳转到页面、工具或资源…"
          />
          <kbd>ESC</kbd>
        </div>
        <span id="console-command-hint" className="console-command-hint">
          输入关键字过滤；↑↓ 选择，Home/End 跳首尾，Enter 打开，Esc 关闭
        </span>
        <div className="command-results" id={listboxId} role="listbox" aria-label="页面结果">
          {!query.trim() && recent.length ? (
            <div className="command-section-label">最近访问</div>
          ) : null}
          {items.map((item, index) => (
            <button
              key={item.id}
              id={optionId(index)}
              ref={(node) => { optionRefs.current[index] = node; }}
              className={`command-result${selected === index ? " is-selected" : ""}`}
              role="option"
              aria-selected={selected === index}
              onMouseEnter={() => setSelected(index)}
              onClick={() => choose(item.id)}
            >
              <span className="command-result-icon"><Icon name={item.id as IconName} /></span>
              <span className="command-result-copy"><strong>{item.label}</strong><small>{item.hint}</small></span>
              {!query.trim() && recent.some((page) => page.id === item.id) ? (
                <span className="command-current">最近</span>
              ) : props.page === item.id ? (
                <span className="command-current">当前</span>
              ) : null}
              <span className="command-arrow" aria-hidden="true">↵</span>
            </button>
          ))}
          {!items.length ? <div className="command-empty">没有找到匹配页面</div> : null}
        </div>
        <div className="command-footer">
          <span><kbd>↑</kbd><kbd>↓</kbd>选择</span>
          <span><kbd>Enter</kbd>打开</span>
          <span><kbd>Esc</kbd>关闭</span>
          <button
            type="button"
            className="console-command-refresh"
            disabled={props.refreshing}
            onClick={() => props.onRefreshStatus()}
          >
            {props.refreshing ? "刷新中…" : "刷新控制面状态"}
          </button>
          <button type="button" className="console-command-close" onClick={props.onCloseCommand} aria-label="关闭快速跳转">
            关闭
          </button>
        </div>
      </div>
    </dialog>
  );
}
