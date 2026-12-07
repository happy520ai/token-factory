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
  /**
   * 正在进行的补读（refresh 返回了 Promise）。期间重复的
   * focus / visibilitychange / 定时器事件一律忽略，直到它 settle
   * （成功或失败都释放），避免上一轮快照还没回来就并发发起下一轮。
   */
  let inFlight: Promise<unknown> | null = null;
  /** 取消订阅后不再做任何补读，即使还有事件在途。 */
  let unsubscribed = false;

  const isVisible = (): boolean => document.visibilityState !== "hidden";
  const run = (): void => {
    if (unsubscribed) return;
    if (!isVisible()) return;
    if (options.isEnabled && !options.isEnabled()) return;
    if (inFlight) return;
    const now = Date.now();
    if (now - lastRun < MIN_REFRESH_GAP_MS) return;
    lastRun = now;
    let result: unknown;
    try {
      result = refresh();
    } catch {
      // 自动刷新失败不打扰：页面保留上次快照，用户仍可手动刷新。
      // 同步抛错没有 Promise，不占 in-flight，下一次事件照常补读。
      return;
    }
    if (result && typeof (result as Promise<unknown>).then === "function") {
      const pending = result as Promise<unknown>;
      inFlight = pending;
      // settle（成功或拒绝）都释放守卫；拒绝照旧吞掉，不产生未处理 rejection。
      void pending.then(
        () => { inFlight = null; },
        () => { inFlight = null; },
      );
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
    unsubscribed = true;
    stopTimer();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("focus", run);
  };
}
