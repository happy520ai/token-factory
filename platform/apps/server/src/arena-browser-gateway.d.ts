import type { FastifyReply, FastifyRequest } from "fastify";
import { type ArenaEvaluationResult, type ArenaStreamFrame } from "@coding-hub/engines";
import { ArenaBrowserRelay } from "./arena-browser-relay.js";
import type { PlatformService } from "./service.js";
/** Each live service owns its own ephemeral connections; nothing is persisted. */
export declare function arenaBrowserRelay(service: PlatformService): ArenaBrowserRelay;
/** Worker credentials are relay-only and cannot authenticate ordinary gateway routes. */
export declare function handleArenaBrowserGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean>;
export declare function streamBrowserEvaluation(service: PlatformService, ownerId: string, content: string, signal: AbortSignal): AsyncGenerator<ArenaStreamFrame>;
export declare function evaluateBrowserEvaluation(service: PlatformService, ownerId: string, content: string, signal: AbortSignal): Promise<ArenaEvaluationResult>;
