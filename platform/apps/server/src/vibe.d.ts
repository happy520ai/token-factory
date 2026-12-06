import type { EngineModel } from "@coding-hub/engines";
export declare const VIBE_UPSTREAM_MODEL = "zai-glm-5-3-flash";
export declare const VIBE_MODEL = "vibe/zai-glm-5-3-flash";
export declare const VIBE_MAX_BODY_BYTES: number;
export declare class VibeError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(message: string, status?: number, code?: string);
}
export interface VibeRequest {
    system: string;
    prompt: string;
    stream: boolean;
}
/** This is a narrow text bridge, not a claim of full OpenAI compatibility. */
export declare function prepareVibeRequest(payload: unknown): VibeRequest;
export declare function vibeAssistantText(payload: unknown): string;
export interface VibeClientOptions {
    cliPath: string;
    home: string;
    workDir: string;
    timeoutMs?: number;
    maxConcurrent?: number;
    proxy?: string;
    env?: NodeJS.ProcessEnv;
    /** Allows an offline fixture to stand in for the official executable. */
    cliArgs?: string[];
}
/** Uses the official CLI's OS-keyring login; no credentials are extracted. */
export declare class VibeClient {
    private readonly options;
    private readonly active;
    private stopped;
    private readonly timeoutMs;
    private readonly maxConcurrent;
    private readonly env;
    constructor(options: VibeClientOptions);
    static fromEnv(env: NodeJS.ProcessEnv): VibeClient | null;
    models(): EngineModel[];
    close(): void;
    complete(request: VibeRequest, signal?: AbortSignal): Promise<string>;
    private run;
}
