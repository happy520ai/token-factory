export declare function fetchWithRetry(url: string, init: RequestInit, attempts?: number, delayMs?: number): Promise<Response>;
export declare function fetchText(url: string, headers?: Record<string, string>): Promise<string>;
