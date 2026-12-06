export interface ArenaBrowserRelayOptions {
    /** Deadline for one browser job. Defaults to 3 minutes. */
    timeoutMs?: number;
    /** Lifetime of one issued credential. Defaults to 30 minutes. */
    sessionTtlMs?: number;
    /** Injectable clock for deterministic tests. */
    now?: () => number;
}
export interface ArenaBrowserRelayConnectResult {
    token: string;
    expiresAt: number;
}
export interface ArenaBrowserRelayStatus {
    connected: boolean;
    /** A job exists and is waiting for the browser / its result. */
    pending: boolean;
    /** The browser has explicitly confirmed the live job. */
    submitted: boolean;
    expiresAt: number | null;
}
export interface ArenaBrowserRelayClaim {
    id: string;
    prompt: string;
    deadline: number;
}
export interface ArenaBrowserRelayRequestOptions {
    allowSideEffects: boolean;
    signal?: AbortSignal;
}
export interface ArenaBrowserRelayResult {
    /** Upstream conversation UUID reported by the browser. */
    id: string;
    /** Raw upstream response frames; deliberately not parsed by the broker. */
    frames: string;
}
export declare class ArenaBrowserRelayError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, message: string, status: number);
}
export declare class ArenaBrowserRelay {
    #private;
    constructor(options?: ArenaBrowserRelayOptions);
    /** Issues a fresh 32-byte relay credential and invalidates the previous one. */
    connect(ownerId: string): ArenaBrowserRelayConnectResult;
    /** Safe projection: never returns a token, prompt, job id or frames. */
    status(ownerId: string): ArenaBrowserRelayStatus;
    /** Returns the one queued job exactly once; later polls return null. */
    claim(token: string): ArenaBrowserRelayClaim | null;
    /** A confirmation is bound to exactly one live job; repeats are conflicts. */
    confirm(token: string, jobId: string): void;
    /** Resolves the request only after confirmation and validated upstream data. */
    complete(token: string, jobId: string, payload: {
        id: string;
        frames: string;
    }): void;
    /** Rejects the live job with a fixed enum error, never caller text. */
    fail(token: string, jobId: string, code: string): void;
    /** Cancels any live job and removes this worker's credential. */
    disconnect(token: string): void;
    /**
     * Queues one prompt for the connected browser. All validation happens before
     * any state is created, so invalid or pre-aborted calls cannot leak a job.
     */
    request(ownerId: string, prompt: string, options: ArenaBrowserRelayRequestOptions): Promise<ArenaBrowserRelayResult>;
}
