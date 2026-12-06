import type { FastifyInstance } from "fastify";
import { type QuworkApi } from "./quwork-api.js";
import type { QuworkManagedManager } from "./quwork-managed.js";
export interface QuworkCaptchaConfig {
    enabled: boolean;
    region: string;
    prefix: string;
    sceneId: string;
}
/** 由控制面统一 admin hook 保护。正常发送短信仅由用户明确操作触发，后台任务不发短信。 */
export declare function registerQuworkRoutes(app: FastifyInstance, options: {
    api: Pick<QuworkApi, "sendCode" | "login">;
    manager: Pick<QuworkManagedManager, "list" | "enroll" | "setEnabled">;
    captcha: () => Promise<QuworkCaptchaConfig>;
    now?: () => number;
}): void;
