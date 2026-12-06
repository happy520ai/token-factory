import type { Agent2ApiAdapter } from "@coding-hub/engines";
import { type WebLoginEngine } from "./web-login.js";
type LoginAdapter = Pick<Agent2ApiAdapter, "startLogin" | "loginStatus" | "completeLogin" | "cancelLogin">;
export declare function createWebLoginEngine(adapter: LoginAdapter, options?: {
    sleep?: (ms: number) => Promise<void>;
    maxPolls?: number;
}): WebLoginEngine;
export {};
