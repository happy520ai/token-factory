import { type WebLoginBrowser, type WebLoginCookie, type WebLoginInput } from "./web-login-types.js";
export interface WebLoginEngine {
    start(provider: string): Promise<{
        state: string;
        authUrl: string;
    }>;
    complete(state: string, credential: string): Promise<{
        accountId: string;
    }>;
    cancel(state: string): Promise<void>;
}
export interface WebLoginProvider {
    id: string;
    label: string;
    navigationHosts: readonly string[];
    resourceHosts: readonly string[];
    credential(cookies: WebLoginCookie[], now: number): string | null;
}
export declare function doubaoCredential(cookies: WebLoginCookie[], now: number): string | null;
export declare const WEB_LOGIN_PROVIDERS: readonly WebLoginProvider[];
export type WebLoginState = "starting" | "pending" | "verifying" | "complete" | "cancelled" | "expired" | "error";
export interface WebLoginPublicSession {
    id: string;
    providerId: string;
    label: string;
    status: WebLoginState;
    expiresAt: number;
    viewport: {
        width: number;
        height: number;
    };
    hostname?: string;
    accountId?: string;
    error?: string;
    syncPending?: boolean;
}
export declare class WebLoginError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode: number);
}
export declare function parseWebLoginInput(input: unknown): WebLoginInput;
export declare class WebLoginManager {
    private readonly options;
    private readonly sessions;
    private readonly timer;
    private readonly now;
    private closing;
    constructor(options: {
        browser: WebLoginBrowser;
        engine: WebLoginEngine;
        providers?: readonly WebLoginProvider[];
        now?: () => number;
        ttlMs?: number;
        maxActive?: number;
        onComplete?: () => Promise<void>;
    });
    capabilities(): Promise<{
        providers: {
            id: string;
            label: string;
        }[];
        viewport: {
            width: 1024;
            height: 720;
        };
        ttlMs: number;
        available: boolean;
        reason?: string;
    }>;
    start(providerId: string, owner: string): Promise<WebLoginPublicSession>;
    status(id: string, owner: string): Promise<WebLoginPublicSession>;
    screenshot(id: string, owner: string): Promise<Buffer>;
    input(id: string, owner: string, raw: unknown): Promise<void>;
    complete(id: string, owner: string): Promise<WebLoginPublicSession>;
    cancel(id: string, owner: string): Promise<WebLoginPublicSession>;
    sweep(): Promise<void>;
    close(): Promise<void>;
    private finish;
    private get;
    private requireActive;
    private expire;
    private release;
    private publicSession;
}
