export interface QuworkImportResult {
    providerId: string;
    accountId: string;
    created: boolean;
    accountCreated: boolean;
    tokenSynced: boolean;
    alias?: string;
}
/** 带 HTTP 语义的导入错误；message 可直接给客户端，绝不夹带子进程原文。 */
export declare class QuworkImportError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode: number);
}
export interface QuworkExecOptions {
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
    shell: false;
    encoding: "utf8";
}
/** 子进程执行器，测试时注入替身。 */
export type QuworkSyncRunner = (executablePath: string, args: string[], options: QuworkExecOptions) => Promise<{
    stdout: string;
    stderr: string;
}>;
export declare function setQuworkRunnerForTest(runner: QuworkSyncRunner | null): void;
/**
 * 执行导入。失败只抛 QuworkImportError（可带 HTTP 状态码），不泄露子进程输出。
 * @param options.name 可选面板名称
 * @param options.runner 注入的子进程执行器（测试用）
 */
export declare function importQuworkAccount(options?: {
    name?: unknown;
    runner?: QuworkSyncRunner;
}): Promise<QuworkImportResult>;
