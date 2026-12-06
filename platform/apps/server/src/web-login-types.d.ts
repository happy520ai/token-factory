export declare const WEB_LOGIN_VIEWPORT: {
    readonly width: 1024;
    readonly height: 720;
};
export interface WebLoginCookie {
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Strict" | "Lax" | "None";
}
export type WebLoginInput = {
    type: "click";
    x: number;
    y: number;
} | {
    type: "move";
    x: number;
    y: number;
} | {
    type: "down";
    x: number;
    y: number;
} | {
    type: "up";
    x: number;
    y: number;
} | {
    type: "scroll";
    deltaX: number;
    deltaY: number;
} | {
    type: "key";
    key: string;
} | {
    type: "text";
    text: string;
};
export declare const WEB_LOGIN_KEYS: Set<string>;
export interface WebLoginBrowserOptions {
    url: string;
    navigationHosts: readonly string[];
    resourceHosts: readonly string[];
}
export interface WebLoginBrowserSession {
    screenshot(): Promise<Buffer>;
    input(input: WebLoginInput): Promise<void>;
    cookies(): Promise<WebLoginCookie[]>;
    hostname(): string;
    close(): Promise<void>;
}
export interface WebLoginBrowserAvailability {
    available: boolean;
    reason?: string;
}
export interface WebLoginBrowser {
    available(): Promise<WebLoginBrowserAvailability>;
    open(options: WebLoginBrowserOptions): Promise<WebLoginBrowserSession>;
    close(): Promise<void>;
}
