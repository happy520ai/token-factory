/**
 * 页面可见时的轻量自动刷新。
 *
 * 控制台多数页面只在打开时读一次快照，开关或发布状态在别处（另一个标签页、
 * 另一位管理员、脚本调接口）变了，停在原地的页面就一直显示旧数据。这里在
 * 「回到页面」时立即补读一次，可见期间再按固定间隔补读；页面隐藏时不轮询。
 * 传进来的 refresh 自己负责吞错，这里只管时机。
 */
export interface VisibleRefreshOptions {
  /** 可见期间的补读间隔；0 或负数表示只在回到页面时补读。 */
  intervalMs?: number;
  /** 返回 false 时跳过这一次（例如正在保存，不想中途换快照）。 */
  isEnabled?: () => boolean;
}

/** 两次补读之间的最小间隔：切回标签页时 visibilitychange 与 focus 会先后触发。 */
export const MIN_REFRESH_GAP_MS = 1_000;

export function subscribeVisibleRefresh(
  refresh: () => unknown,
  options: VisibleRefreshOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? 60_000;
  let timer: number | null = null;
  let lastRun = 0;

  const isVisible = (): boolean => document.visibilityState !== "hidden";
  const run = (): void => {
    if (!isVisible()) return;
    if (options.isEnabled && !options.isEnabled()) return;
    const now = Date.now();
    if (now - lastRun < MIN_REFRESH_GAP_MS) return;
    lastRun = now;
    try {
      const result = refresh();
      if (result && typeof (result as Promise<unknown>).then === "function") {
        (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // 自动刷新失败不打扰：页面保留上次快照，用户仍可手动刷新。
    }
  };
  const stopTimer = (): void => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
  const startTimer = (): void => {
    if (timer === null && intervalMs > 0) timer = window.setInterval(run, intervalMs);
  };
  const onVisibilityChange = (): void => {
    if (isVisible()) {
      run();
      startTimer();
    } else {
      stopTimer();
    }
  };

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("focus", run);
  if (isVisible()) startTimer();

  return () => {
    stopTimer();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("focus", run);
  };
}
