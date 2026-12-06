/** MAIA client failures, shaped like `ArenaClientError` for the gateway. */
export type MaiaClientErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "quota_exhausted"
  | "upstream_error"
  | "invalid_stream"
  | "response_too_large"
  | "transport_unavailable"
  | "timeout"
  | "aborted";

export class MaiaClientError extends Error {
  constructor(readonly code: MaiaClientErrorCode, message: string, readonly status: number) {
    super(message);
    this.name = "MaiaClientError";
  }
}
