import type { FastifyReply, FastifyRequest } from "fastify";
import type { PlatformService } from "./service.js";
/**
 * Returns `true` when this request belongs to Arena (and was fully handled),
 * `false` when the ordinary gateway should take over.
 */
export declare function handleArenaGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean>;
