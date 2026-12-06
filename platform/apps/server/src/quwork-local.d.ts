import type { QuworkDeviceInfo } from "./quwork-api.js";
import type { QuworkCaptchaConfig } from "./quwork-routes.js";
interface LocalOptions {
    installDir?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
    runCommand?: (executable: string, args: string[]) => Promise<string | null>;
}
/** 仅读取已安装官方客户端；不生成设备身份，不写注册表或客户端登录库。 */
export declare function createQuworkLocal(options?: LocalOptions): {
    getDeviceInfo(): Promise<QuworkDeviceInfo>;
    getClientVersion(): Promise<string>;
    getCaptchaConfig(): Promise<QuworkCaptchaConfig>;
    getCaptchaSdk(): Promise<Buffer>;
};
export declare const getQuworkDeviceInfo: () => Promise<QuworkDeviceInfo>;
export declare const getQuworkClientVersion: () => Promise<string>;
export declare const getQuworkCaptchaConfig: () => Promise<QuworkCaptchaConfig>;
export declare const getQuworkCaptchaSdk: () => Promise<Buffer<ArrayBufferLike>>;
export {};
