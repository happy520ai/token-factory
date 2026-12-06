import type { FastifyReply, FastifyRequest } from "fastify";
import type { PlatformService } from "./service.js";
/** Explicit namespace only: Vibe never participates in engine failover. */
export declare function handleVibeGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean>;
