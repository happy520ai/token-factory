import type { FastifyInstance, FastifyRequest } from "fastify";
import { type WebLoginManager } from "./web-login.js";
export declare function webLoginSameOrigin(request: Pick<FastifyRequest, "headers">, publicOrigin?: string): boolean;
export declare function registerWebLoginRoutes(app: FastifyInstance, options: {
    manager: WebLoginManager;
    authorize(request: FastifyRequest): string | null;
    publicOrigin?: string;
}): void;
