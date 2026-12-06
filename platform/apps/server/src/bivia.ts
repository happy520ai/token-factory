import type { BiviaKeyRecord, SecretBox, Store } from "@coding-hub/core";

export const BIVIA_API_BASE = "https://api.articul8.ai/bivia";
export const BIVIA_MAX_REQUEST_BYTES = 10 * 1024 * 1024;
export const BIVIA_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const BIVIA_TIMEOUT_MS = 90_000;

const POST_PATHS = new Set([
  "/boolean",
  "/choice",
  "/decide",
  "/score",
  "/set",
  "/span",
  "/extract",
  "/ground",
  "/ds",
  "/v1/systemone",
]);

/** Resolve a gateway-relative decision path to a fixed Articul8 endpoint. */
export function resolveBiviaUpstreamPath(endpoint: string, method: string): string | null {
  if (method === "GET" && endpoint === "/v1/bivia/models") return "/v1/models";
  if (method === "GET" && endpoint === "/v1/bivia/capabilities") return "/capabilities";
  if (method !== "POST" || !endpoint.startsWith("/v1/bivia/")) return null;
  const path = endpoint.slice("/v1/bivia".length);
  return POST_PATHS.has(path) ? path : null;
}

export class BiviaError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "bivia_upstream_error") {
    super(message);
    this.name = "BiviaError";
  }
}

export interface BiviaForwardResult {
  status: number;
  contentType: string;
  body: string;
  keyId: string;
}

type Fetcher = typeof fetch;

function shouldFailover(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

function orderedKeys(store: Store): BiviaKeyRecord[] {
  return store.listBiviaKeys()
    .filter((key) => key.enabled)
    .sort((left, right) => left.uses - right.uses || (left.lastUsedAt ?? 0) - (right.lastUsedAt ?? 0));
}

/** Direct, bounded decision API client with encrypted key-pool rotation. */
export class BiviaClient {
  constructor(
    private readonly store: Store,
    private readonly secrets: SecretBox,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  async forward(path: string, method: "GET" | "POST", body: Buffer | null, signal?: AbortSignal): Promise<BiviaForwardResult> {
    const keys = orderedKeys(this.store);
    if (keys.length === 0) throw new BiviaError("No enabled Bivia API keys are configured", 503, "bivia_unavailable");

    let lastResult: BiviaForwardResult | null = null;
    let lastError: BiviaError | null = null;

    for (const key of keys) {
      let token: string;
      try {
        token = this.secrets.decrypt(key.envelope);
      } catch {
        this.store.noteBiviaKeyUse(key.id, false);
        lastError = new BiviaError("A stored Bivia credential could not be decrypted", 500, "bivia_credential_error");
        continue;
      }

      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(BIVIA_TIMEOUT_MS)])
        : AbortSignal.timeout(BIVIA_TIMEOUT_MS);
      try {
        const response = await this.fetcher(new URL(`${BIVIA_API_BASE}${path}`), {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" && body ? { body: body.toString("utf8") } : {}),
          signal: requestSignal,
          redirect: "error",
        });
        const chunks: Uint8Array[] = [];
        let responseBytes = 0;
        if (response.body) {
          const reader = response.body.getReader();
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            responseBytes += chunk.value.byteLength;
            if (responseBytes > BIVIA_MAX_RESPONSE_BYTES) {
              await reader.cancel().catch(() => {});
              this.store.noteBiviaKeyUse(key.id, false);
              throw new BiviaError("Bivia response exceeded the 8 MiB gateway limit", 502, "bivia_response_too_large");
            }
            chunks.push(chunk.value);
          }
        }
        const bytes = new Uint8Array(responseBytes);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        this.store.noteBiviaKeyUse(key.id, response.ok);
        const text = new TextDecoder().decode(bytes).split(token).join("[redacted]");
        lastResult = {
          status: response.status,
          contentType: response.headers.get("content-type") ?? "application/json; charset=utf-8",
          body: text,
          keyId: key.id,
        };
        if (response.ok || !shouldFailover(response.status)) return lastResult;
      } catch (error) {
        if (error instanceof BiviaError) throw error;
        this.store.noteBiviaKeyUse(key.id, false);
        if (signal?.aborted) throw new BiviaError("Bivia request cancelled", 499, "bivia_cancelled");
        if (requestSignal.aborted) {
          lastError = new BiviaError("Bivia upstream request timed out", 504, "bivia_timeout");
          continue;
        }
        lastError = new BiviaError("Bivia upstream request failed", 502, "bivia_upstream_error");
      }
    }

    if (lastResult) return lastResult;
    throw lastError ?? new BiviaError("Bivia upstream is unavailable", 502, "bivia_upstream_error");
  }
}
