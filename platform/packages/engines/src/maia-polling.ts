import { encodeEngineIoPacket, MaiaSocketError, parseEngineIoPacket, splitEngineIoPackets } from "./maia-socket.js";

export interface MaiaSocketMessageEvent {
  data: unknown;
}

export interface MaiaSocketLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
  send(packet: string): void;
  close(): void;
}

/**
 * Socket.IO client over Engine.IO HTTP long-polling.
 *
 * The MAIA browser client enables `withCredentials`; the live server sets a
 * `server_id` affinity cookie on the polling handshake. Node's built-in
 * WebSocket cannot attach that cookie, while long-polling can preserve it on
 * every GET/POST. This small transport implements only the observed text
 * packet subset (no binary attachments), keeps cookie/token data out of errors,
 * and queues incoming frames until listeners attach.
 */
export class MaiaPollingSocket implements MaiaSocketLike {
  private state = 0;
  private sid = "";
  private cookie = "";
  private closed = false;
  private readonly listeners = new Map<string, Set<(event: any) => void>>();
  private readonly controller = new AbortController();
  private readonly packets: string[] = [];
  private readonly maxResponseBytes: number;
  private readonly request: typeof globalThis.fetch;
  private pollTask: Promise<void> | undefined;
  private postQueue: Promise<void> = Promise.resolve();
  private notify: (() => void) | undefined;

  constructor(
    private readonly baseUrl: string,
    options: { fetch?: typeof globalThis.fetch; maxResponseBytes?: number } = {},
  ) {
    this.request = options.fetch ?? globalThis.fetch;
    this.maxResponseBytes = options.maxResponseBytes ?? 8_388_608;
  }

  get readyState(): number { return this.state; }

  addEventListener(type: string, listener: (event: any) => void): void {
    const group = this.listeners.get(type) ?? new Set();
    group.add(listener);
    this.listeners.set(type, group);
    if (type === "message") this.flushQueued();
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  async connect(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error("MAIA polling connection aborted");
    signal.addEventListener("abort", () => this.close(), { once: true });
    const handshakeSignal = AbortSignal.any([signal, this.controller.signal, AbortSignal.timeout(20_000)]);
    const response = await this.request(this.endpoint(), {
      method: "GET",
      headers: { accept: "text/plain" },
      signal: handshakeSignal,
    });
    if (!response.ok) throw new Error(`MAIA polling handshake returned HTTP ${response.status}`);
    this.readCookie(response);
    const [openPacket] = splitEngineIoPackets(await response.text());
    if (!openPacket) throw new MaiaSocketError("polling handshake returned no packet");
    const open = parseEngineIoPacket(openPacket);
    if (open.type !== "open") throw new MaiaSocketError("polling handshake did not return an open packet");
    this.sid = open.sid;
    this.state = 1;

    // Send namespace CONNECT before starting the long poll; the server queues
    // its 40/chat acknowledgement until the GET below.
    await this.post("0/chat,", signal);
    this.emit("open", {});
    this.pollTask = this.poll(signal);
  }

  send(packet: string): void {
    if (this.closed || !this.sid) throw new Error("MAIA polling socket is closed");
    this.postQueue = this.postQueue.then(() => this.post(packet, this.controller.signal));
    void this.postQueue.catch((error) => this.fail(error));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.state = 3;
    this.controller.abort();
    if (this.sid) void this.postControl("1", AbortSignal.timeout(1000)).catch(() => undefined);
    this.emit("close", {});
    this.wake();
  }

  private endpoint(): string {
    const url = new URL("/socket.io/", this.baseUrl);
    url.searchParams.set("EIO", "4");
    url.searchParams.set("transport", "polling");
    if (this.sid) url.searchParams.set("sid", this.sid);
    return url.toString();
  }

  private headers(contentType?: string): Headers {
    const headers = new Headers({ accept: "text/plain" });
    if (contentType) headers.set("content-type", contentType);
    if (this.cookie) headers.set("cookie", this.cookie);
    return headers;
  }

  private readCookie(response: Response): void {
    const header = response.headers.get("set-cookie");
    if (!header) return;
    // MAIA currently sets one server_id cookie. Keep only the first name=value
    // pair; attributes are not sent back in the Cookie request header.
    this.cookie = header.split(",").map((entry) => entry.trim().split(";")[0]).filter(Boolean).join("; ");
  }

  private async post(socketPayload: string, signal: AbortSignal): Promise<void> {
    // This method receives a Socket.IO payload (0/chat or 2/chat); wrap it in
    // the Engine.IO MESSAGE packet type 4 for polling.
    await this.postControl(`4${socketPayload}`, signal);
  }

  private async postControl(packet: string, signal: AbortSignal): Promise<void> {
    const response = await this.request(this.endpoint(), {
      method: "POST",
      headers: this.headers("text/plain;charset=UTF-8"),
      body: packet,
      signal: AbortSignal.any([signal, this.controller.signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`MAIA polling POST returned HTTP ${response.status}`);
    const text = await response.text();
    if (text !== "ok") throw new Error("MAIA polling POST was not acknowledged");
  }

  private async poll(signal: AbortSignal): Promise<void> {
    try {
      while (!this.closed && !signal.aborted) {
        const response = await this.request(this.endpoint(), {
          method: "GET",
          headers: this.headers(),
          signal: AbortSignal.any([signal, this.controller.signal, AbortSignal.timeout(45_000)]),
        });
        if (!response.ok) throw new Error(`MAIA polling GET returned HTTP ${response.status}`);
        const raw = await response.text();
        if (raw.length > this.maxResponseBytes) throw new MaiaSocketError("polling response exceeds configured limit");
        for (const packet of splitEngineIoPackets(raw)) {
          const parsed = parseEngineIoPacket(packet);
          if (parsed.type === "ping") {
            this.send(encodeEngineIoPacket({ type: "pong" }));
          } else if (parsed.type === "close") {
            this.closed = true;
            this.state = 3;
            this.emit("close", {});
            return;
          } else if (parsed.type === "message") {
            this.pushMessage(parsed.payload);
          } else if (parsed.type === "unknown" && /^(?:40|41|42|43|44)/.test(parsed.raw)) {
            // Compatibility with the raw Socket.IO frames observed from MAIA.
            this.pushMessage(parsed.raw);
          }
        }
      }
    } catch (error) {
      if (!this.closed && !signal.aborted && !this.controller.signal.aborted) this.fail(error);
    }
  }

  private pushMessage(data: string): void {
    if (this.listeners.get("message")?.size) this.emit("message", { data } satisfies MaiaSocketMessageEvent);
    else this.packets.push(data);
    this.wake();
  }

  private flushQueued(): void {
    while (this.packets.length && !this.closed) {
      const data = this.packets.shift()!;
      this.emit("message", { data } satisfies MaiaSocketMessageEvent);
    }
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.state = 3;
    // Do not include URLs, request bodies, cookies or auth messages in errors.
    this.emit("error", { message: error instanceof Error ? error.message : "MAIA polling transport failed" });
    this.emit("close", {});
    this.wake();
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  private wake(): void {
    const resolve = this.notify;
    this.notify = undefined;
    resolve?.();
  }
}
