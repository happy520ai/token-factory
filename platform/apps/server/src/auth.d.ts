import type { FastifyReply, FastifyRequest } from "fastify";
import type { PlatformService } from "./service.js";
export declare const SESSION_COOKIE = "hub_session";
export declare function createSessionToken(secret: string): string;
export declare function verifySessionToken(token: string | undefined, secret: string): boolean;
export declare function bearerToken(request: FastifyRequest): string | null;
export type Principal = {
    id: string;
    kind: "admin" | "client";
    via: "session" | "token";
};
export declare function authenticateGateway(request: FastifyRequest, service: PlatformService): Principal | null;
export declare function authenticateAdmin(request: FastifyRequest, service: PlatformService): Principal | null;
export declare function setSessionCookie(reply: FastifyReply, token: string): void;
export declare function clearSessionCookie(reply: FastifyReply): void;
