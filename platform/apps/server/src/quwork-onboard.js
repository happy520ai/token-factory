import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
const execFile = promisify(execFileCallback);
/**
 * 把「当前客户端已登录的 QuWork 账号」导入账号池。
 *
 * 这里只做一件很窄的事：用固定的绝对脚本路径拉起 `quwork-sync.mjs --json`，
 * 让它复用客户端本机的登录态，按 user.id 稳定身份把账号落库（新号追加、旧号保留）。
 * 控制面不接受任意 db/path/argv，也不会把子进程的 stderr/stdout 或令牌透传给客户端——
 * 失败只回一句通用提示，细节留在服务端日志。
 *
 * 脚本路径相对本文件解析（src → server → apps → platform → scripts/quwork-sync.mjs）。
 */
const MODULE_DIR = typeof __dirname === "string" ? __dirname : dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = resolve(MODULE_DIR, "../../../scripts/quwork-sync.mjs");
const TIMEOUT_MS = 60_000;
// 结果对象很小，maxBuffer 收紧即可；超出视为异常而不是无限读。
const MAX_BUFFER = 64 * 1024;
/**
 * 清掉这些变量，防止环境把子进程指向别的引擎/data 目录/profile，
 * 避免任意转发或静默读写错误配置。
 */
const FORBIDDEN_ENV_KEYS = ["ENGINE_BASE", "PLATFORM_BASE", "QURWORK_DB"];
/** 带 HTTP 语义的导入错误；message 可直接给客户端，绝不夹带子进程原文。 */
export class QuworkImportError extends Error {
    statusCode;
    constructor(message, statusCode) {
        super(message);
        this.statusCode = statusCode;
        this.name = "QuworkImportError";
    }
}
const defaultRunner = (scriptPath, args, options) => execFile(scriptPath, args, options);
/**
 * 测试注入点：路由层调用 importQuworkAccount() 时无法传 runner，
 * 测试用这个钩子临时替换子进程执行器。传 undefined 恢复默认。
 */
let runnerOverride = null;
export function setQuworkRunnerForTest(runner) {
    runnerOverride = runner;
}
// 同一时间只允许一个导入在跑，避免并发重复导入同一客户端账号。
let inFlight = false;
/** 校验可选 name：仅接受字符串、去空格、<=80，其余一律 400。 */
function normalizeName(name) {
    if (name === undefined || name === null)
        return undefined;
    if (typeof name !== "string")
        throw new QuworkImportError("name 必须是字符串", 400);
    const trimmed = name.trim();
    if (!trimmed)
        return undefined;
    if (trimmed.length > 80)
        throw new QuworkImportError("name 不能超过 80 个字符", 400);
    return trimmed;
}
/** 只产出 --json 和可选 --name，绝不透传任意 argv。 */
function buildArgs(name) {
    const args = ["--json"];
    if (name)
        args.push("--name", name);
    return args;
}
/** 继承进程 env，但剥掉会改变脚本目标的几个变量。 */
function buildEnv() {
    const env = { ...process.env };
    for (const key of FORBIDDEN_ENV_KEYS)
        delete env[key];
    return env;
}
/** 只保留白名单字段并做类型校验，不回传 JSON 原文。 */
function parseResult(stdout) {
    let raw;
    try {
        raw = JSON.parse(stdout);
    }
    catch {
        throw new QuworkImportError("QuWork 导入返回了无法解析的结果", 502);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new QuworkImportError("QuWork 导入返回格式异常", 502);
    }
    const record = raw;
    const providerId = typeof record.providerId === "string" ? record.providerId : "";
    const accountId = typeof record.accountId === "string" ? record.accountId : "";
    if (!providerId || !accountId) {
        throw new QuworkImportError("QuWork 导入未返回有效的账号标识", 502);
    }
    if ([record.created, record.accountCreated, record.tokenSynced].some((value) => typeof value !== "boolean")) {
        throw new QuworkImportError("QuWork 导入返回状态格式异常", 502);
    }
    const result = {
        providerId,
        accountId,
        created: record.created,
        accountCreated: record.accountCreated,
        tokenSynced: record.tokenSynced,
    };
    if (typeof record.alias === "string" && record.alias.trim()) {
        result.alias = record.alias.trim();
    }
    return result;
}
/**
 * 执行导入。失败只抛 QuworkImportError（可带 HTTP 状态码），不泄露子进程输出。
 * @param options.name 可选面板名称
 * @param options.runner 注入的子进程执行器（测试用）
 */
export async function importQuworkAccount(options = {}) {
    const runner = options.runner ?? runnerOverride ?? defaultRunner;
    const name = normalizeName(options.name);
    if (inFlight) {
        throw new QuworkImportError("已有一次 QuWork 导入在进行，请稍候再试", 409);
    }
    inFlight = true;
    try {
        const { stdout } = await runner(process.execPath, [SCRIPT_PATH, ...buildArgs(name)], {
            env: buildEnv(),
            timeout: TIMEOUT_MS,
            maxBuffer: MAX_BUFFER,
            shell: false,
            encoding: "utf8",
        });
        return parseResult(stdout);
    }
    catch (error) {
        if (error instanceof QuworkImportError)
            throw error;
        // 不区分超时/非零退出/解析失败的具体差异，避免把 stderr 或令牌带给客户端。
        throw new QuworkImportError("QuWork 导入失败，请确认客户端已正常登录后重试", 502);
    }
    finally {
        inFlight = false;
    }
}
//# sourceMappingURL=quwork-onboard.js.map