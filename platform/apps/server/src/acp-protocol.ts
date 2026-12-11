// ACP（Agent Client Protocol）传输层：换行分隔的 JSON-RPC 2.0 over stdio。
//
// 只做协议底座，不认识任何业务方法：请求/响应配对、通知分发、反向请求回调、
// 超时与断线清理。进程管理与会话语义在 acp-host.ts。

export type AcpId = string | number;

export interface AcpRequestMessage {
  jsonrpc: "2.0";
  id: AcpId;
  method: string;
  params?: unknown;
}

export interface AcpNotificationMessage {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface AcpResponseMessage {
  jsonrpc: "2.0";
  id: AcpId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type AcpInboundMessage = AcpRequestMessage | AcpNotificationMessage | AcpResponseMessage;

export interface AcpProtocolOptions {
  /** 写出到子进程 stdin（一行一条消息，不含换行）。 */
  write(line: string): void;
  /** 单条消息上限，防止异常输出撑爆内存；默认 8 MiB。 */
  maxLineBytes?: number;
  /** 默认请求超时；session/prompt 由调用方单独给。 */
  requestTimeoutMs?: number;
  onNotification?(method: string, params: unknown): void;
  /** Agent 反向请求（如 session/request_permission、fs/*）。返回 Promise 时按异步结果回包。 */
  onRequest?(method: string, params: unknown, id: AcpId): unknown | Promise<unknown>;
  onProtocolError?(error: Error): void;
}

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INTERNAL_ERROR = -32603;

export class AcpProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "AcpProtocolError";
    this.code = code;
  }
}

export class AcpConnection {
  private readonly options: Required<Pick<AcpProtocolOptions, "maxLineBytes" | "requestTimeoutMs">> & AcpProtocolOptions;
  private readonly pending = new Map<string, Pending>();
  private buffer = "";
  private closed: Error | null = null;
  private nextId = 1;

  constructor(options: AcpProtocolOptions) {
    this.options = {
      maxLineBytes: 8 * 1024 * 1024,
      requestTimeoutMs: 60_000,
      ...options,
    };
  }

  get isClosed(): boolean {
    return this.closed !== null;
  }

  /** 喂入子进程 stdout 分片；按换行切分并逐条处理。 */
  feed(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const raw = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (raw.trim()) this.handleLine(raw);
      index = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > this.options.maxLineBytes) {
      const error = new AcpProtocolError(JSONRPC_INTERNAL_ERROR, `ACP 单行消息超过 ${this.options.maxLineBytes} 字节上限`);
      this.buffer = "";
      this.options.onProtocolError?.(error);
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId;
    this.nextId += 1;
    const key = String(id);
    return new Promise<T>((resolve, reject) => {
      const limit = timeoutMs ?? this.options.requestTimeoutMs;
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new AcpProtocolError(408, `ACP 请求 ${method} 超时（${limit}ms）`));
      }, limit);
      timer.unref?.();
      this.pending.set(key, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.settle(key, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id: AcpId, result: unknown): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", id, result });
  }

  respondError(id: AcpId, code: number, message: string): void {
    if (this.closed) return;
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  /** 断线：拒绝所有在途请求并停止处理后续输入。 */
  close(reason: string | Error = "ACP 连接已关闭"): void {
    if (this.closed) return;
    this.closed = reason instanceof Error ? reason : new Error(reason);
    for (const [key] of this.pending) this.settle(key, this.closed);
    this.buffer = "";
  }

  private settle(key: string, error: Error): void {
    const item = this.pending.get(key);
    if (!item) return;
    this.pending.delete(key);
    clearTimeout(item.timer);
    item.reject(error);
  }

  private write(message: unknown): void {
    this.options.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      this.options.onProtocolError?.(new AcpProtocolError(-32700, `ACP 无法解析的 JSON 行：${(error as Error).message}`));
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      this.options.onProtocolError?.(new AcpProtocolError(-32600, "ACP 收到非法消息（非对象）"));
      return;
    }
    const message = parsed as Record<string, unknown>;
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) {
        this.options.onNotification?.(message.method, message.params);
        return;
      }
      this.handleRequest(message.id as AcpId, message.method, message.params);
      return;
    }
    if (message.id === undefined || message.id === null) {
      this.options.onProtocolError?.(new AcpProtocolError(-32600, "ACP 响应缺少 id"));
      return;
    }
    this.handleResponse(String(message.id), message as unknown as AcpResponseMessage);
  }

  private handleResponse(key: string, message: AcpResponseMessage): void {
    const item = this.pending.get(key);
    if (!item) return; // 超时后迟到的响应直接丢弃
    this.pending.delete(key);
    clearTimeout(item.timer);
    if (message.error) {
      item.reject(new AcpProtocolError(message.error.code, message.error.message, message.error.data));
      return;
    }
    item.resolve(message.result);
  }

  private handleRequest(id: AcpId, method: string, params: unknown): void {
    const handler = this.options.onRequest;
    if (!handler) {
      this.respondError(id, JSONRPC_METHOD_NOT_FOUND, `客户端未实现 ${method}`);
      return;
    }
    let result: unknown;
    try {
      result = handler(method, params, id);
    } catch (error) {
      this.respondError(id, JSONRPC_INTERNAL_ERROR, (error as Error).message);
      return;
    }
    if (result && typeof (result as Promise<unknown>).then === "function") {
      (result as Promise<unknown>).then(
        (value) => this.respond(id, value),
        (error) => this.respondError(id, JSONRPC_INTERNAL_ERROR, (error as Error).message),
      );
      return;
    }
    this.respond(id, result);
  }
}
