import { createHmac, timingSafeEqual } from "node:crypto";
export const SESSION_COOKIE = "hub_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
function sign(payload, secret) {
    return createHmac("sha256", secret).update(payload).digest("base64url");
}
export function createSessionToken(secret) {
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = String(exp);
    return `${payload}.${sign(payload, secret)}`;
}
export function verifySessionToken(token, secret) {
    if (!token)
        return false;
    const [payload, signature] = token.split(".");
    if (!payload || !signature)
        return false;
    const expected = Buffer.from(sign(payload, secret), "utf8");
    const actual = Buffer.from(signature, "utf8");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
        return false;
    return Number(payload) > Date.now();
}
function parseCookies(header) {
    const output = {};
    for (const part of (header ?? "").split(";")) {
        const index = part.indexOf("=");
        if (index < 0)
            continue;
        output[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    }
    return output;
}
export function bearerToken(request) {
    const authorization = request.headers.authorization;
    if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
        return authorization.slice("Bearer ".length).trim();
    }
    const apiKey = request.headers["x-api-key"];
    return typeof apiKey === "string" ? apiKey.trim() : null;
}
export function authenticateGateway(request, service) {
    const token = bearerToken(request);
    if (token) {
        const found = service.store.authenticate(token);
        return found ? { ...found, via: "token" } : null;
    }
    const session = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (verifySessionToken(session, service.sessionSecret))
        return { id: "admin", kind: "admin", via: "session" };
    return null;
}
export function authenticateAdmin(request, service) {
    const token = bearerToken(request);
    if (token) {
        const found = service.store.authenticate(token);
        if (found?.kind === "admin")
            return { ...found, via: "token" };
    }
    const session = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (verifySessionToken(session, service.sessionSecret))
        return { id: "admin", kind: "admin", via: "session" };
    return null;
}
export function setSessionCookie(reply, token) {
    const secure = process.env.PLATFORM_SECURE_COOKIE === "1";
    reply.header("set-cookie", `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? "; Secure" : ""}`);
}
export function clearSessionCookie(reply) {
    reply.header("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
//# sourceMappingURL=auth.js.map