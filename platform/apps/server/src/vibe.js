import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
export const VIBE_UPSTREAM_MODEL = "zai-glm-5-3-flash";
export const VIBE_MODEL = `vibe/${VIBE_UPSTREAM_MODEL}`;
export const VIBE_MAX_BODY_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SYSTEM = "You are a text-only conversation assistant. Follow the conversation's system instructions. Answer the last user message. No tools are available. The JSON conversation provided by the user preserves prior message roles.";
export class VibeError extends Error {
    status;
    code;
    constructor(message, status = 502, code = "vibe_upstream_error") {
        super(message);
        this.status = status;
        this.code = code;
        this.name = "VibeError";
    }
}
function object(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function invalid(message) {
    throw new VibeError(message, 400, "vibe_invalid_request");
}
/** This is a narrow text bridge, not a claim of full OpenAI compatibility. */
export function prepareVibeRequest(payload) {
    if (!object(payload))
        invalid("Request body must be an object");
    if (Object.keys(payload).some((key) => !["model", "messages", "stream"].includes(key))) {
        invalid("Vibe supports only model, messages and stream; tools and generation parameters are not supported");
    }
    if (payload.model !== VIBE_MODEL)
        invalid(`Only the verified Vibe model is supported: ${VIBE_MODEL}`);
    if (payload.stream !== undefined && typeof payload.stream !== "boolean")
        invalid("stream must be a boolean");
    if (!Array.isArray(payload.messages) || payload.messages.length === 0 || payload.messages.length > 32) {
        invalid("messages must contain between 1 and 32 text messages");
    }
    const system = [SYSTEM];
    const conversation = [];
    for (const message of payload.messages) {
        if (!object(message) || Object.keys(message).some((key) => key !== "role" && key !== "content")) {
            invalid("Message metadata and tool calls are not supported");
        }
        const { role, content } = message;
        if (!["system", "user", "assistant"].includes(String(role)) || typeof content !== "string") {
            invalid("Only system/user/assistant messages with string content are supported");
        }
        if (role === "system") {
            if (conversation.length)
                invalid("System messages must precede the conversation");
            system.push(content);
        }
        else {
            conversation.push({ role: role, content });
        }
    }
    if (conversation.at(-1)?.role !== "user")
        invalid("The conversation must end with a user message");
    return { system: system.join("\n\n"), prompt: JSON.stringify(conversation), stream: payload.stream === true };
}
export function vibeAssistantText(payload) {
    if (!Array.isArray(payload))
        throw new VibeError("Official Vibe CLI returned an invalid response");
    const texts = [];
    for (const entry of payload) {
        if (!object(entry) || entry.type !== "message" || entry.role !== "assistant")
            continue;
        if (entry.generationStatus !== "completed" || !Array.isArray(entry.content))
            continue;
        for (const block of entry.content) {
            if (object(block) && block.type === "text" && typeof block.text === "string")
                texts.push(block.text);
        }
    }
    if (!texts.join(""))
        throw new VibeError("Official Vibe CLI returned no completed assistant text");
    return texts.join("");
}
/** The Windows CLI launcher can have a native child: terminate the whole tree. */
function killVibeProcess(child) {
    if (!child.pid)
        return Promise.resolve();
    if (process.platform !== "win32") {
        try {
            process.kill(-child.pid, "SIGKILL");
        }
        catch {
            child.kill("SIGKILL");
        }
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const killer = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore" });
        killer.once("error", () => { child.kill("SIGKILL"); resolve(); });
        killer.once("close", (code) => { if (code !== 0)
            child.kill("SIGKILL"); resolve(); });
    });
}
/** Uses the official CLI's OS-keyring login; no credentials are extracted. */
export class VibeClient {
    options;
    active = new Set();
    stopped = false;
    timeoutMs;
    maxConcurrent;
    env;
    constructor(options) {
        this.options = options;
        if (![options.cliPath, options.home, options.workDir].every(isAbsolute)) {
            throw new Error("Vibe CLI, home and work directory must be absolute paths");
        }
        this.timeoutMs = options.timeoutMs ?? 80_000;
        this.maxConcurrent = options.maxConcurrent ?? 1;
        if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 600_000) {
            throw new Error("Vibe timeout must be between 1 and 600000 ms");
        }
        if (!Number.isSafeInteger(this.maxConcurrent) || this.maxConcurrent < 1 || this.maxConcurrent > 4) {
            throw new Error("Vibe concurrency must be between 1 and 4");
        }
        const source = options.env ?? process.env;
        // Only OS/runtime settings cross this boundary, never platform keys or tokens.
        this.env = {};
        for (const [key, value] of Object.entries(source)) {
            if (/^(path|pathext|systemroot|windir|comspec|home|userprofile|appdata|localappdata|programdata|temp|tmp|lang|lc_all|http_proxy|https_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|requests_ca_bundle)$/i.test(key)) {
                this.env[key] = value;
            }
        }
        this.env.VIBE_HOME = options.home;
        this.env.PYTHONIOENCODING = "utf-8";
        this.env.PYTHONUTF8 = "1";
        if (options.proxy) {
            this.env.HTTP_PROXY = options.proxy;
            this.env.HTTPS_PROXY = options.proxy;
        }
    }
    static fromEnv(env) {
        if (env.VIBE_ENABLED !== "1")
            return null;
        const cliPath = env.VIBE_CLI_PATH?.trim();
        const home = env.VIBE_HOME?.trim();
        if (!cliPath || !home)
            throw new Error("VIBE_ENABLED=1 requires VIBE_CLI_PATH and VIBE_HOME");
        return new VibeClient({
            cliPath, home, workDir: tmpdir(), env,
            ...(env.VIBE_TIMEOUT_MS ? { timeoutMs: Number(env.VIBE_TIMEOUT_MS) } : {}),
            ...(env.VIBE_MAX_CONCURRENT ? { maxConcurrent: Number(env.VIBE_MAX_CONCURRENT) } : {}),
            ...(env.VIBE_PROXY?.trim() ? { proxy: env.VIBE_PROXY.trim() } : {}),
        });
    }
    models() {
        return [{ id: VIBE_MODEL, name: "GLM 5.3 Flash (Vibe CLI)", ownedBy: "mistral-vibe", kind: "chat", inputModalities: ["text"], outputModalities: ["text"] }];
    }
    close() {
        this.stopped = true;
        for (const controller of this.active)
            controller.abort();
    }
    async complete(request, signal) {
        if (this.stopped)
            throw new VibeError("Vibe adapter is stopping", 503, "vibe_unavailable");
        if (signal?.aborted)
            throw new VibeError("Vibe request cancelled", 499, "vibe_cancelled");
        if (this.active.size >= this.maxConcurrent)
            throw new VibeError("Vibe CLI concurrency limit reached; retry later", 429, "vibe_busy");
        const controller = new AbortController();
        this.active.add(controller);
        const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        let directory;
        try {
            await mkdir(this.options.workDir, { recursive: true, mode: 0o700 });
            directory = await mkdtemp(join(this.options.workDir, "request-"));
            const systemFile = join(directory, "system.txt");
            const promptFile = join(directory, "prompt.txt");
            await Promise.all([
                writeFile(systemFile, request.system, { encoding: "utf8", mode: 0o600 }),
                writeFile(promptFile, request.prompt, { encoding: "utf8", mode: 0o600 }),
            ]);
            const stdout = await this.run(directory, systemFile, promptFile, combined);
            let payload;
            try {
                payload = JSON.parse(stdout);
            }
            catch {
                throw new VibeError("Official Vibe CLI returned invalid JSON");
            }
            return vibeAssistantText(payload);
        }
        catch (error) {
            if (error instanceof VibeError)
                throw error;
            throw new VibeError("Official Vibe CLI could not complete the request");
        }
        finally {
            if (directory)
                await rm(directory, { recursive: true, force: true }).catch(() => { });
            this.active.delete(controller);
        }
    }
    run(directory, systemFile, promptFile, signal) {
        if (signal.aborted)
            return Promise.reject(new VibeError("Vibe request cancelled", 499, "vibe_cancelled"));
        const args = [
            ...(this.options.cliArgs ?? []), "--model", VIBE_UPSTREAM_MODEL,
            "--prompt-file", promptFile, "--system-prompt-file", systemFile, "--output", "json",
            "--disabled-tools", "*", "--max-turns", "1", "--max-price", "0",
            "--time-limit", String(Math.max(1, Math.ceil(this.timeoutMs / 1000))),
        ];
        return new Promise((resolve, reject) => {
            const child = spawn(this.options.cliPath, args, { cwd: directory, env: this.env, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
            const chunks = [];
            let bytes = 0;
            let failure;
            let termination;
            const stop = (error) => {
                failure ??= error;
                termination ??= killVibeProcess(child);
            };
            const abort = () => stop(new VibeError("Vibe request cancelled", 499, "vibe_cancelled"));
            const timer = setTimeout(() => stop(new VibeError("Official Vibe CLI timed out", 504, "vibe_timeout")), this.timeoutMs);
            signal.addEventListener("abort", abort, { once: true });
            child.stdout.on("data", (chunk) => {
                bytes += chunk.length;
                if (bytes > MAX_OUTPUT_BYTES)
                    stop(new VibeError("Official Vibe CLI response exceeded the size limit"));
                else
                    chunks.push(chunk);
            });
            // Drain stderr without retaining or exposing prompts, credentials or config.
            child.stderr.resume();
            child.on("error", () => { failure ??= new VibeError("Official Vibe CLI could not be started", 503, "vibe_unavailable"); });
            child.on("close", async (code) => {
                clearTimeout(timer);
                signal.removeEventListener("abort", abort);
                await termination;
                if (failure)
                    reject(failure);
                else if (code === 3)
                    reject(new VibeError("Official Vibe CLI time or run budget was exhausted", 504, "vibe_timeout"));
                else if (code !== 0)
                    reject(new VibeError("Official Vibe CLI failed; check the local CLI login and configuration"));
                else
                    resolve(Buffer.concat(chunks).toString("utf8"));
            });
            if (signal.aborted)
                abort();
        });
    }
}
//# sourceMappingURL=vibe.js.map