import { type IncomingMessage, type ServerResponse } from "node:http";
import { type JsonObject, type RelayOptions } from "./reliable-responses.js";
export interface ReliableGatewayOptions {
    upstreamBase: string;
    tokens: string[];
    port?: number;
    attemptTimeoutMs?: number;
    idleTimeoutMs?: number;
    heartbeatMs?: number;
    fetch?: typeof fetch;
    relay?: Pick<RelayOptions, "retryDelayMs" | "wait" | "maxBufferedBytes">;
    /**
     * Models that enter the recovery engine. Defaults to `isReliableModel`,
     * which currently matches nothing: the Xingchi pool this relay was built
     * for is gone. Tests pass a name explicitly so the engine keeps its
     * coverage without putting a retired model back on the live path.
     */
    isReliable?(model: unknown): boolean;
    log?(event: JsonObject): void;
}
/** A loopback front relay: the existing authenticated account pool stays upstream. */
export declare function startReliableGateway(options: ReliableGatewayOptions): Promise<{
    server: import("http").Server<typeof IncomingMessage, typeof ServerResponse>;
    address: string;
    close(): Promise<void>;
}>;
