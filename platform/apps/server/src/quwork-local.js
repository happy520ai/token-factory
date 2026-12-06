import { execFile } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
const unavailable = () => new Error("QuWork 官方客户端资源不可用，请检查本机安装并先启动客户端");
const command = (executable, args) => new Promise((resolve) => {
    execFile(executable, args, { shell: false, windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024, encoding: "utf8" }, (error, stdout) => resolve(error ? null : stdout));
});
/** 仅读取已安装官方客户端；不生成设备身份，不写注册表或客户端登录库。 */
export function createQuworkLocal(options = {}) {
    const installDir = path.resolve(options.installDir ?? process.env.QUWORK_INSTALL_DIR ?? "F:/QuWork");
    const home = options.homeDir ?? homedir();
    const platform = options.platform ?? process.platform;
    const runCommand = options.runCommand ?? command;
    const archivePath = path.join(installDir, "resources", "app.asar");
    let cached = null;
    async function archive() {
        const info = await stat(archivePath);
        if (cached?.mtime === info.mtimeMs && cached.size === info.size)
            return cached;
        const file = await open(archivePath, "r");
        try {
            const prefix = Buffer.alloc(16);
            if ((await file.read(prefix, 0, 16, 0)).bytesRead !== 16)
                throw unavailable();
            const headerSize = prefix.readUInt32LE(4);
            const jsonSize = prefix.readUInt32LE(12);
            if (prefix.readUInt32LE(0) !== 4 || headerSize < 8 || headerSize > 16 * 1024 * 1024
                || prefix.readUInt32LE(8) !== headerSize - 4 || jsonSize < 2 || jsonSize > headerSize - 8
                || 8 + headerSize > info.size)
                throw unavailable();
            const json = Buffer.alloc(jsonSize);
            if ((await file.read(json, 0, json.length, 16)).bytesRead !== json.length)
                throw unavailable();
            const tree = JSON.parse(json.toString("utf8"));
            if (!tree?.files || typeof tree.files !== "object" || Array.isArray(tree.files))
                throw unavailable();
            cached = { mtime: info.mtimeMs, size: info.size, tree, dataStart: 8 + headerSize };
            return cached;
        }
        finally {
            await file.close();
        }
    }
    async function resource(name, limit) {
        const index = await archive();
        let node = index.tree;
        for (const component of name.split("/")) {
            if (!/^[\w.@-]+$/.test(component) || component === "..")
                throw unavailable();
            node = node?.files && Object.hasOwn(node.files, component) ? node.files[component] : undefined;
        }
        if (!node || node.files || node.unpacked || node.link || typeof node.offset !== "string" || !/^\d+$/.test(node.offset)
            || !Number.isSafeInteger(node.size) || node.size < 1 || node.size > limit)
            throw unavailable();
        const offset = Number(node.offset);
        const start = index.dataStart + offset;
        if (!Number.isSafeInteger(start) || start < index.dataStart || start + node.size > index.size)
            throw unavailable();
        const file = await open(archivePath, "r");
        try {
            const buffer = Buffer.alloc(node.size);
            if ((await file.read(buffer, 0, buffer.length, start)).bytesRead !== buffer.length)
                throw unavailable();
            return buffer;
        }
        finally {
            await file.close();
        }
    }
    async function metadata() {
        const value = JSON.parse((await resource("package.json", 1024 * 1024)).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value))
            throw unavailable();
        return value;
    }
    async function deviceDir() {
        const source = (await resource("config/app.public.config.js", 256 * 1024)).toString("utf8");
        const relative = source.match(/\bhomeDirectoryName\s*:\s*['"]([\w./-]+)['"]/)?.[1];
        if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes(".."))
            throw unavailable();
        const directory = path.join(path.dirname(path.resolve(home, relative)), ".user-device");
        const fromHome = path.relative(path.resolve(home), directory);
        if (fromHome.startsWith("..") || path.isAbsolute(fromHome))
            throw unavailable();
        return directory;
    }
    async function deviceUuid(directory) {
        const valid = (value) => typeof value === "string" && !!value.trim()
            && value.trim().length <= 64 && !/[\r\n\u0000]/.test(value);
        if (platform === "win32") {
            const configured = process.env.SystemRoot ?? process.env.windir;
            const root = configured && path.win32.isAbsolute(configured) ? configured : "C:\\Windows";
            const executable = path.win32.join(root, "System32", "reg.exe");
            for (const key of ["HKCU\\SOFTWARE\\QuWork\\Device", "HKLM\\SOFTWARE\\QuWork\\Device"]) {
                const output = await runCommand(executable, ["query", key, "/v", "DeviceUuid"]).catch(() => null);
                const value = output?.match(/^\s*DeviceUuid\s+REG_SZ\s+(\S+)\s*$/im)?.[1];
                if (valid(value))
                    return value.trim();
            }
            return "";
        }
        if (platform === "darwin") {
            const value = (await runCommand("/usr/bin/security", ["find-generic-password", "-a", "device-uuid", "-s", "com.quwork.desktop", "-w"]).catch(() => null))?.trim();
            if (valid(value))
                return value;
        }
        try {
            const value = JSON.parse(await readFile(path.join(directory, "device-uuid.json"), "utf8"));
            const uuid = value?.deviceUuid;
            return valid(uuid) ? uuid.trim() : "";
        }
        catch {
            return "";
        }
    }
    return {
        async getDeviceInfo() {
            try {
                const directory = await deviceDir();
                const value = JSON.parse(await readFile(path.join(directory, "device-identity.json"), "utf8"));
                if (typeof value.identifier !== "string" || !/^[a-f0-9]{64}$/i.test(value.identifier))
                    throw unavailable();
                const pkg = await metadata();
                let channelId = "desktop_client";
                if (pkg.qurworkChannel !== undefined) {
                    const channel = pkg.qurworkChannel;
                    if (!channel || typeof channel !== "object" || typeof channel.isChannelPackage !== "boolean")
                        throw unavailable();
                    if (channel.isChannelPackage) {
                        if (typeof channel.channelId !== "string" || !/^[\w.-]{1,128}$/.test(channel.channelId))
                            throw unavailable();
                        channelId = channel.channelId;
                    }
                }
                return { identifier: value.identifier, uuid: await deviceUuid(directory), channelId };
            }
            catch {
                throw unavailable();
            }
        },
        async getClientVersion() {
            try {
                const value = (await readFile(path.join(installDir, "version"), "utf8")).trim();
                if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value) || value.length > 64)
                    throw unavailable();
                return value;
            }
            catch {
                throw unavailable();
            }
        },
        async getCaptchaConfig() {
            try {
                const source = (await resource("config/app.config.js", 256 * 1024)).toString("utf8");
                // 静态提取受限公开配置；不 eval/import 安装包代码，不根据缺项跳过滑块。
                const block = source.match(/\bcaptcha\s*:\s*\{\s*region\s*:\s*['"]([\w-]+)['"]\s*,\s*prefix\s*:\s*\{([^}]+)\}\s*,\s*sceneId\s*:\s*\{([^}]+)\}/);
                const region = block?.[1];
                const prefix = block?.[2]?.match(/\bprod\s*:\s*['"]([\w-]+)['"]/)?.[1];
                const sceneId = block?.[3]?.match(/\bprod\s*:\s*['"]([\w-]+)['"]/)?.[1];
                if (!region || !prefix || !sceneId)
                    throw unavailable();
                return { enabled: true, region, prefix, sceneId };
            }
            catch {
                throw unavailable();
            }
        },
        async getCaptchaSdk() {
            try {
                const index = await archive();
                const files = index.tree.files?.dist?.files?.assets?.files;
                const names = Object.keys(files ?? {}).filter((name) => /^aliyun_captcha_skd-[\w-]+\.js$/.test(name));
                if (names.length !== 1)
                    throw unavailable();
                return await resource(`dist/assets/${names[0]}`, 3 * 1024 * 1024);
            }
            catch {
                throw unavailable();
            }
        },
    };
}
const local = createQuworkLocal();
export const getQuworkDeviceInfo = () => local.getDeviceInfo();
export const getQuworkClientVersion = () => local.getClientVersion();
export const getQuworkCaptchaConfig = () => local.getCaptchaConfig();
export const getQuworkCaptchaSdk = () => local.getCaptchaSdk();
//# sourceMappingURL=quwork-local.js.map