export type StreamFailureCode =
  | "upstream_stream_incomplete"
  | "upstream_stream_error"
  | "upstream_stream_frame_too_large";

/** Hold only the unfinished SSE event so a cut JSON/UTF-8 frame never escapes. */
export class SseFrameBuffer {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private lineLength = 0;
  private carriageReturn = false;
  private blankCarriageReturn = false;
  private hasFields = false;

  constructor(private readonly limit = 8 * 1024 * 1024) {}

  push(chunk: Uint8Array): { bytes: Uint8Array | null; overflow: boolean } {
    if (!chunk.byteLength) return { bytes: null, overflow: false };
    let boundary = -1;
    let overflow = false;
    for (let i = 0; i < chunk.byteLength; i++) {
      const byte = chunk[i]!;
      if (this.carriageReturn) {
        this.carriageReturn = false;
        if (byte === 10) {
          if (this.hasFields) this.size++;
          if (this.blankCarriageReturn) {
            boundary = i + 1;
            this.size = 0;
            this.hasFields = false;
          } else if (!this.hasFields) boundary = i + 1;
          this.blankCarriageReturn = false;
          if (this.size > this.limit) { overflow = true; break; }
          continue;
        }
        if (this.blankCarriageReturn) {
          boundary = i;
          this.size = 0;
          this.hasFields = false;
        }
        this.blankCarriageReturn = false;
      }
      if (this.lineLength === 0 && byte !== 10 && byte !== 13 && byte !== 58) this.hasFields = true;
      if (this.hasFields) this.size++;
      if (this.size > this.limit) { overflow = true; break; }
      if (byte === 13) {
        this.carriageReturn = true;
        this.blankCarriageReturn = this.lineLength === 0;
        this.lineLength = 0;
      } else if (byte === 10) {
        if (this.lineLength === 0) {
          boundary = i + 1;
          this.size = 0;
          this.hasFields = false;
        }
        this.lineLength = 0;
      } else {
        this.lineLength++;
      }
      // Leading comments cannot dispatch data and may be arbitrarily long.
      // Pass them through rather than buffering heartbeats behind a size cap.
      if (!this.hasFields) boundary = i + 1;
    }
    let bytes: Uint8Array | null = null;
    if (boundary >= 0) {
      if (boundary) this.chunks.push(chunk.subarray(0, boundary));
      bytes = this.take();
    }
    if (overflow) this.chunks = [];
    else if (boundary < chunk.byteLength) this.chunks.push(chunk.subarray(Math.max(0, boundary)));
    return { bytes, overflow };
  }

  /** A forwarded, unterminated comment must not swallow the synthetic event. */
  failureSeparator(): Uint8Array | null {
    return !this.hasFields && this.lineLength > 0 ? new Uint8Array([10, 10]) : null;
  }

  /** Flush a complete JSON tail lacking a separator, but discard cut event data. */
  finish(): Uint8Array | null {
    const bytes = this.take();
    if (!bytes) return null;
    if (this.carriageReturn && this.blankCarriageReturn) return bytes;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const data = text.split(/\r\n|\r|\n/)
        .filter((line) => line === "data" || line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""));
      const value = data.join("\n").trim();
      if (data.length && value !== "[DONE]") JSON.parse(value);
      const complete = new Uint8Array(bytes.byteLength + 2);
      complete.set(bytes);
      complete.set([10, 10], bytes.byteLength);
      return complete;
    } catch {
      return null;
    }
  }

  private take(): Uint8Array | null {
    if (!this.chunks.length) return null;
    const chunks = this.chunks;
    this.chunks = [];
    if (chunks.length === 1) return chunks[0]!;
    const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
}

/** Static protocol errors only: upstream exception messages can contain secrets. */
export function streamFailureFrame(endpoint: string, code: StreamFailureCode, sequenceNumber = 0): Uint8Array | null {
  const message = code === "upstream_stream_incomplete"
    ? "Upstream stream ended before completion. The partial response is incomplete."
    : code === "upstream_stream_frame_too_large"
      ? "Upstream SSE event exceeded the gateway buffer limit. The partial response is incomplete."
      : "Upstream stream was interrupted before completion. The partial response is incomplete.";
  let event = "";
  let value: Record<string, unknown>;
  if (endpoint === "/v1/chat/completions") {
    value = { error: { message, type: "server_error", code } };
  } else if (endpoint === "/v1/responses") {
    event = "event: error\n";
    value = { type: "error", code, message, param: null, sequence_number: Math.max(0, sequenceNumber) };
  } else if (endpoint === "/v1/messages") {
    event = "event: error\n";
    value = { type: "error", error: { type: "api_error", message } };
  } else if (/^\/v1beta\/models\/.+:streamGenerateContent$/.test(endpoint)) {
    value = { error: { code: 502, message, status: "UNAVAILABLE" } };
  } else {
    return null;
  }
  return new TextEncoder().encode(`${event}data: ${JSON.stringify(value)}\n\n`);
}
