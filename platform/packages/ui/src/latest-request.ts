/**
 * 只保留「最新一次请求」结果的并发闸门。
 *
 * 目标：筛选快速切换（A → B → A）时，旧请求无论成功、失败还是 finally
 * 都不能覆盖新请求的结果 / 错误 / loading；卸载后彻底静默。
 *
 * 设计要点：
 * - 每次真正发起请求都会分配递增的 generation，并创建 AbortController。
 * - 新 key 会中止旧请求；旧请求回调前先校验自己仍是 active。
 * - 同 key 已有 in-flight 时直接复用其 promise（同查询自动刷新不重叠）。
 * - dispose() 中止全部请求并禁止后续任何回调。
 *
 * 本模块不依赖 React / DOM，可直接用 node:test 验证。
 */

export interface LatestRequestGateHandlers<T> {
  /** 最新请求成功时调用（旧请求的 value 永远不会到这里）。 */
  onSuccess(value: T, key: string, generation: number): void;
  /** 最新请求失败时调用（旧请求的 error 永远不会到这里）。 */
  onError(error: unknown, key: string, generation: number): void;
  /** loading 归属：只对当前 active 请求发 true / false。 */
  onLoading(loading: boolean, key: string, generation: number): void;
  /** 旧请求被新请求取代时调用，调用方可据此标注「上次结果 / 更新中」。 */
  onSuperseded?(key: string, generation: number): void;
}

interface ActiveRecord<T> {
  key: string;
  generation: number;
  controller: AbortController;
  promise: Promise<T | undefined>;
}

export class LatestRequestGate<T> {
  private generation = 0;
  private active: ActiveRecord<T> | null = null;
  private disposed = false;

  constructor(private readonly handlers: LatestRequestGateHandlers<T>) {}

  /** 当前 active 请求的 queryKey；没有进行中请求时为 null。 */
  get pendingKey(): string | null {
    return this.active?.key ?? null;
  }

  /** 是否已卸载/销毁。 */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** 指定 key 是否正在进行中（供自动刷新判断，避免重叠请求）。 */
  isPending(key: string): boolean {
    return !this.disposed && this.active?.key === key;
  }

  /**
   * 发起请求。
   * - 同 key 且已有 in-flight：直接返回已有 promise，不重复发请求。
   * - 新 key：中止旧请求，旧请求的一切回调都被丢弃。
   */
  run(key: string, task: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (this.disposed) return Promise.resolve(undefined);

    if (this.active?.key === key) return this.active.promise;

    if (this.active) {
      const previous = this.active;
      previous.controller.abort();
      this.handlers.onSuperseded?.(previous.key, previous.generation);
    }

    const generation = ++this.generation;
    const controller = new AbortController();
    const record: ActiveRecord<T> = {
      key,
      generation,
      controller,
      promise: Promise.resolve(undefined),
    };
    this.active = record;
    this.handlers.onLoading(true, key, generation);

    const promise = (async (): Promise<T | undefined> => {
      try {
        const value = await task(controller.signal);
        if (this.isCurrent(record) && !controller.signal.aborted) {
          this.handlers.onSuccess(value, key, generation);
          return value;
        }
        return undefined;
      } catch (error) {
        if (this.isCurrent(record) && !controller.signal.aborted) {
          this.handlers.onError(error, key, generation);
        }
        return undefined;
      } finally {
        // 旧请求的 finally 不得把新请求的 loading 关掉。
        if (this.isCurrent(record)) {
          this.active = null;
          this.handlers.onLoading(false, key, generation);
        }
      }
    })();

    record.promise = promise;
    return promise;
  }

  /** 卸载：中止在途请求，后续任何 success/error/finally 都不再触发回调。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.active) {
      this.active.controller.abort();
      this.active = null;
    }
  }

  private isCurrent(record: ActiveRecord<T>): boolean {
    return !this.disposed && this.active === record;
  }
}
