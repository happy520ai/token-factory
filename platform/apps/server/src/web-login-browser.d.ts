import { type WebLoginBrowser } from "./web-login-types.js";
export declare function allowedLoginUrl(raw: string, hosts: readonly string[], socket?: boolean): boolean;
export declare function publicLoginAddress(address: string): boolean;
export declare function createWebLoginBrowser(env?: NodeJS.ProcessEnv): WebLoginBrowser;
