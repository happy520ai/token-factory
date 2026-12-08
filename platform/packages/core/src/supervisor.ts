import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { appendRotatingLog } from "./rotating-log.js";
import type { EngineId, EngineStateRecord } from "./store.js";

export interface EngineSpec {
  id: EngineId;
  title: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  healthUrl: string;
  healthTimeoutMs?: number;
  cwd?: string;
  /** Loopback ports that must be free before spawning, so a foreign process is never adopted. */
  guardPorts?: number[];
}

export interface EngineRuntime extends EngineStateRecord {
  title: string;
  healthUrl: string;
  restarts: number;
  lastError: string | null;
}

type Listener = (state: EngineRuntime) => void;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Owns engine child processes: spawn, health poll, log capture, backoff restart.
 * Engines are never exposed beyond loopback; the control plane is their only client.
 */
export class Supervisor {
  private readonly runtimes = new Map<EngineId, EngineRuntime>();
  private readonly children = new Map<EngineId, ChildProcess>();
  private readonly timers = new Map<EngineId, NodeJS.Timeout>();
  private readonly listeners = new Set<Listener>();
  private readonly specs = new Map<EngineId, EngineSpec>();
  private stopping = false;

  constructor(
    private readonly logDir: string,
    private readonly onEvent: (level: string, scope: string, message: string) => void,
  ) {
    mkdirSync(logDir, { recursive: true });
  }

  register(spec: EngineSpec): void {
    this.specs.set(spec.id, spec);
    this.runtimes.set(spec.id, {
      id: spec.id,
      title: spec.title,
      status: "stopped",
      pid: null,
      startedAt: null,
      lastHealth: null,
      detail: "",
      healthUrl: spec.healthUrl,
      restarts: 0,
      lastError: null,
    });
  }

  onState(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(): EngineRuntime[] {
    return [...this.runtimes.values()].map((item) => ({ ...item }));
  }

  /** Record an engine that cannot start (e.g. its binary is not fully downloaded). */
  markUnavailable(id: EngineId, detail: string): void {
    this.update(id, { status: "failed", pid: null, detail, lastError: detail });
    this.onEvent("warn", id, detail);
  }

  get(id: EngineId): EngineRuntime {
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new Error(`unknown engine: ${id}`);
    return { ...runtime };
  }

  async startAll(): Promise<void> {
    for (const id of this.specs.keys()) await this.start(id);
  }

  async start(id: EngineId): Promise<void> {
    if (this.stopping) return;
    const spec = this.specs.get(id);
    const runtime = this.runtimes.get(id);
    if (!spec || !runtime) throw new Error(`unknown engine: ${id}`);
    if (this.children.get(id)?.pid) return;

    for (const port of spec.guardPorts ?? []) {
      if (await portListening(port)) {
        const message = `port 127.0.0.1:${port} is already in use by another process; refusing to adopt it`;
        this.update(id, { status: "failed", pid: null, detail: message, lastError: message });
        this.onEvent("error", id, message);
        throw new Error(message);
      }
    }

    this.update(id, { status: "starting", detail: "spawning", startedAt: Date.now(), lastError: null });
    this.onEvent("info", id, `starting ${spec.command}`);
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.children.set(id, child);
    const logFile = `${this.logDir}/${id}.log`;
    mkdirSync(dirname(logFile), { recursive: true });
    const writeLog = (prefix: string, data: Buffer) => {
      const timestamp = new Date().toISOString();
      const text = data.toString("utf8").split(/\r?\n/).filter(Boolean)
        .map((line) => `${timestamp} ${prefix} ${line}\n`).join("");
      try {
        appendRotatingLog(logFile, text);
      } catch (error) {
        this.onEvent("warn", id, `log capture failed: ${(error as Error).message}`);
      }
    };
    child.stdout?.on("data", (data: Buffer) => writeLog("OUT", data));
    child.stderr?.on("data", (data: Buffer) => writeLog("ERR", data));

    child.once("error", (error) => {
      this.update(id, { status: "failed", detail: error.message, lastError: error.message });
      this.onEvent("error", id, `spawn failed: ${error.message}`);
    });
    child.once("exit", (code, signal) => {
      this.children.delete(id);
      if (this.stopping) {
        this.update(id, { status: "stopped", pid: null, detail: "stopped" });
        return;
      }
      const message = `exited code=${code ?? "null"} signal=${signal ?? "null"}`;
      this.update(id, { status: "failed", pid: null, detail: message, lastError: message });
      this.onEvent("warn", id, message);
      void this.scheduleRestart(id);
    });

    this.update(id, { pid: child.pid ?? null, status: "starting" });
    await this.waitReady(id, child);
  }

  private async waitReady(id: EngineId, child: ChildProcess): Promise<void> {
    const spec = this.specs.get(id)!;
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && this.children.get(id) === child) {
      if (await this.probe(spec.healthUrl, spec.healthTimeoutMs ?? 3000)) {
        this.update(id, { status: "running", lastHealth: Date.now(), detail: "healthy", restarts: 0 });
        this.onEvent("info", id, "healthy");
        this.startHealthLoop(id);
        return;
      }
      await sleep(1000);
    }
    if (this.children.get(id) === child) {
      this.update(id, { status: "unhealthy", detail: "health check timed out after 45s" });
      this.onEvent("warn", id, "health check timed out after 45s");
      this.startHealthLoop(id);
    }
  }

  private startHealthLoop(id: EngineId): void {
    const previous = this.timers.get(id);
    if (previous) clearInterval(previous);
    const spec = this.specs.get(id)!;
    const timer = setInterval(async () => {
      const runtime = this.runtimes.get(id);
      if (!runtime || !this.children.get(id)) return;
      const healthy = await this.probe(spec.healthUrl, spec.healthTimeoutMs ?? 3000);
      const lastHealth = healthy ? Date.now() : runtime.lastHealth;
      const next = healthy ? "running" : "unhealthy";
      if (runtime.status !== next || runtime.lastHealth !== lastHealth) {
        this.update(id, { status: next, lastHealth, detail: healthy ? "healthy" : "health probe failed" });
        if (!healthy) this.onEvent("warn", id, "health probe failed");
      }
    }, 5000);
    this.timers.set(id, timer);
  }

  private async scheduleRestart(id: EngineId): Promise<void> {
    const runtime = this.runtimes.get(id);
    if (!runtime || this.stopping) return;
    const restarts = runtime.restarts + 1;
    if (restarts > 10) {
      this.update(id, { status: "failed", detail: `gave up after ${restarts} restarts`, restarts });
      this.onEvent("error", id, "restart limit reached");
      return;
    }
    const delay = Math.min(1000 * 2 ** Math.min(restarts - 1, 5), 30_000);
    this.update(id, { status: "starting", detail: `restarting in ${delay}ms`, restarts });
    await sleep(delay);
    if (this.stopping) return;
    await this.start(id).catch((error: Error) => {
      this.onEvent("error", id, `restart failed: ${error.message}`);
      void this.scheduleRestart(id);
    });
  }

  private async probe(url: string, timeoutMs: number): Promise<boolean> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return response.ok;
    } catch {
      return false;
    }
  }

  async stop(id: EngineId): Promise<void> {
    this.stopping = true;
    const child = this.children.get(id);
    const timer = this.timers.get(id);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(id);
    }
    if (child?.pid) {
      this.update(id, { status: "stopped", detail: "stopping" });
      child.kill();
      await new Promise<void>((resolve) => {
        const deadline = setTimeout(resolve, 8000);
        child.once("exit", () => {
          clearTimeout(deadline);
          resolve();
        });
      });
    }
    this.children.delete(id);
    this.update(id, { status: "stopped", pid: null, detail: "stopped" });
    this.stopping = false;
  }

  async restart(id: EngineId): Promise<void> {
    await this.stop(id);
    await this.start(id);
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const id of this.specs.keys()) {
      const timer = this.timers.get(id);
      if (timer) clearInterval(timer);
      const child = this.children.get(id);
      if (child) {
        child.kill();
        await sleep(200);
      }
    }
    this.children.clear();
  }

  logPath(id: EngineId): string {
    return `${this.logDir}/${id}.log`;
  }

  private update(id: EngineId, patch: Partial<EngineRuntime>): void {
    const current = this.runtimes.get(id);
    if (!current) return;
    Object.assign(current, patch);
    for (const listener of this.listeners) listener({ ...current });
  }
}

function portListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(700);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}
