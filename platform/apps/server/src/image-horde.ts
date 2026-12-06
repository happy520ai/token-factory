import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SecretBox } from "@coding-hub/core";
import type { EngineModel } from "@coding-hub/engines";
import type { ImageGenResult } from "./image-gen.js";

const API = "https://aihorde.net/api/v2";
const KEY_SLOT = "secret:aihorde_api_key";
const JOBS_SLOT = "image:horde:jobs";
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 5_000;

export class HordeError extends Error {
  constructor(message: string, readonly statusCode = 502, readonly code = "horde_error") {
    super(message);
    this.name = "HordeError";
  }
}

export interface HordeInput {
  model?: unknown;
  prompt?: unknown;
  size?: unknown;
  n?: unknown;
  response_format?: unknown;
}

export interface HordeJob {
  id: string;
  state: "queued" | "processing" | "completed" | "failed" | "cancelled";
  model: string;
  size: string;
  queue_position?: number;
  wait_time?: number;
  error?: string;
  result?: ImageGenResult & { url: string };
}

interface StoredJob extends HordeJob {
  upstreamId: string;
  owner: string;
  tokenId: string;
  createdAt: number;
  checkedAt: number;
  keyEnvelope: string;
}

interface HordeStore {
  kvGet(key: string): string | null;
  kvSet(key: string, value: string): void;
  kvGetJson<T>(key: string, fallback: T): T;
  kvSetJson(key: string, value: unknown): void;
}

export function isHordeModel(model: unknown): model is string {
  return typeof model === "string" && model.startsWith("aihorde/");
}

export function hordeOwner(principal: { kind: string; id: string }): string {
  return principal.kind === "admin" ? "admin" : `token:${principal.id}`;
}

export function prepareHordeInput(input: HordeInput) {
  if (!isHordeModel(input.model) || !input.model.slice(8).trim() || input.model.length > 208) {
    throw new HordeError("model must be aihorde/auto or aihorde/<worker model>", 400, "horde_invalid_request");
  }
  if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 16_000) {
    throw new HordeError("提示词不能为空，且不能超过 16000 个字符", 400, "horde_invalid_request");
  }
  if (input.n !== undefined && input.n !== 1) throw new HordeError("AI Horde 单次仅支持 n=1", 400, "horde_invalid_request");
  if (input.response_format !== undefined && input.response_format !== "b64_json") {
    throw new HordeError("AI Horde supports response_format=b64_json only", 400, "horde_invalid_request");
  }
  const size = input.size === undefined ? "512x512" : input.size;
  const match = typeof size === "string" ? /^(\d{2,4})x(\d{2,4})$/.exec(size) : null;
  const width = Number(match?.[1]);
  const height = Number(match?.[2]);
  if (!match || width < 64 || height < 64 || width > 1024 || height > 1024 || width % 64 || height % 64) {
    throw new HordeError("AI Horde 尺寸必须是 64 的倍数，且每边不超过 1024（建议 512x512）", 400, "horde_invalid_request");
  }
  const workerModel = input.model.slice(8).trim();
  return {
    model: input.model,
    size: size as string,
    payload: {
      prompt: input.prompt.trim(),
      params: { n: 1, width, height, steps: 25 },
      ...(workerModel === "auto" ? {} : { models: [workerModel] }),
      r2: false,
      shared: false,
      nsfw: false,
      censor_nsfw: true,
      trusted_workers: true,
      slow_workers: true,
    },
  };
}

function terminal(job: HordeJob): boolean {
  return job.state === "completed" || job.state === "failed" || job.state === "cancelled";
}

function snapshot(job: StoredJob): HordeJob {
  const { upstreamId: _upstreamId, owner: _owner, tokenId: _tokenId, createdAt: _createdAt,
    checkedAt: _checkedAt, keyEnvelope: _keyEnvelope, ...visible } = job;
  return structuredClone(visible);
}

/** Direct, asynchronous image provider. Jobs and encrypted keys survive a server restart. */
export class HordeImages {
  private readonly fetchImpl: typeof fetch;
  private readonly pending = new Map<string, Promise<HordeJob>>();
  private readonly submitting = new Map<string, number>();

  constructor(private readonly options: {
    store: HordeStore;
    secrets: Pick<SecretBox, "encrypt" | "decrypt">;
    dataDir: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    onTerminal?: (job: { tokenId: string; model: string; status: number; ms: number; ts: number }) => void;
  }) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  config(): { configured: boolean; keyMasked: string | null } {
    const stored = this.options.store.kvGet(KEY_SLOT);
    if (!stored) return { configured: false, keyMasked: null };
    const key = this.options.secrets.decrypt(stored);
    return { configured: true, keyMasked: `••••${key.slice(-4)}` };
  }

  async saveKey(input: unknown): Promise<ReturnType<HordeImages["config"]>> {
    const key = typeof input === "string" ? input.trim() : "";
    if (!/^[\x21-\x7e]{8,256}$/.test(key) || /^0+$/.test(key)) {
      throw new HordeError("请提供非匿名 AI Horde API Key；匿名请求无法关闭图片共享", 400, "horde_invalid_key");
    }
    await this.request("/find_user", key);
    this.options.store.kvSet(KEY_SLOT, this.options.secrets.encrypt(key));
    return this.config();
  }

  models(): EngineModel[] {
    if (!this.config().configured) return [];
    return [{ id: "aihorde/auto", name: "AI Horde · 自动匹配", ownedBy: "aihorde", kind: "image",
      inputModalities: ["text"], outputModalities: ["image"], supportsImageGeneration: true }];
  }

  private jobs(): StoredJob[] {
    return this.options.store.kvGetJson<StoredJob[]>(JOBS_SLOT, []);
  }

  private save(job: StoredJob): void {
    const jobs = this.jobs().filter((item) => item.id !== job.id && this.now() - item.createdAt < JOB_TTL_MS);
    jobs.push(job);
    this.options.store.kvSetJson(JOBS_SLOT, jobs);
  }

  private find(id: string, owner: string): StoredJob {
    const job = this.jobs().find((item) => item.id === id && item.owner === owner && this.now() - item.createdAt < JOB_TTL_MS);
    if (!job) throw new HordeError("AI Horde 任务不存在或已过期", 404, "horde_job_not_found");
    return job;
  }

  private finish(job: StoredJob, state: "completed" | "failed" | "cancelled", error?: string): void {
    const wasTerminal = terminal(job);
    job.state = state;
    job.error = error;
    this.save(job);
    if (!wasTerminal) this.options.onTerminal?.({ tokenId: job.tokenId, model: job.model,
      status: state === "completed" ? 200 : state === "cancelled" ? 499 : 502,
      ts: job.createdAt, ms: this.now() - job.createdAt });
  }

  private async request(path: string, key: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    const deadline = AbortSignal.timeout(30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    try {
      const response = await this.fetchImpl(`${API}${path}`, {
        method: options.method ?? "GET",
        redirect: "error",
        signal,
        headers: { apikey: key, "Client-Agent": "Coding-Hub:0.1:https://aihorde.net", "content-type": "application/json" },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      if (reader) {
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            length += chunk.value.length;
            if (length > MAX_RESPONSE_BYTES) throw new HordeError("AI Horde 响应超过大小上限");
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      if (!response.ok) {
        // Never echo upstream bodies: they may contain the prompt or credentials.
        const status = response.status === 401 || response.status === 403 ? 401 : response.status === 429 ? 429 : response.status === 404 ? 404 : 502;
        throw new HordeError(`AI Horde 请求失败（HTTP ${response.status}）`, status,
          status === 401 ? "horde_invalid_key" : status === 429 ? "horde_rate_limited" : "horde_upstream_error");
      }
      const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("invalid JSON object");
      return payload as Record<string, unknown>;
    } catch (error) {
      if (error instanceof HordeError) throw error;
      if (options.signal?.aborted) throw new HordeError("AI Horde 请求已取消", 499, "horde_cancelled");
      throw new HordeError(deadline.aborted ? "AI Horde 上游响应超时" : "AI Horde 连接失败或响应无效", deadline.aborted ? 504 : 502);
    }
  }

  async submit(input: HordeInput, owner: string, tokenId: string, signal?: AbortSignal): Promise<HordeJob> {
    const prepared = prepareHordeInput(input);
    const keyEnvelope = this.options.store.kvGet(KEY_SLOT);
    if (!keyEnvelope) throw new HordeError("请先托管 AI Horde API Key", 503, "horde_not_configured");
    const jobs = this.jobs().filter((item) => this.now() - item.createdAt < JOB_TTL_MS);
    const reservations = this.submitting.get(owner) ?? 0;
    if (jobs.filter((job) => job.owner === owner && !terminal(job)).length + reservations >= 3 || jobs.length >= 200) {
      throw new HordeError("AI Horde 待处理任务已达上限，请先等待或取消已有任务", 429, "horde_queue_full");
    }
    this.submitting.set(owner, reservations + 1);
    try {
      const key = this.options.secrets.decrypt(keyEnvelope);
      const upstream = await this.request("/generate/async", key, { method: "POST", body: prepared.payload, signal });
      if (typeof upstream.id !== "string" || !/^[\w-]{1,100}$/.test(upstream.id)) throw new HordeError("AI Horde 未返回有效任务 ID");
      const now = this.now();
      const job: StoredJob = { id: randomUUID(), upstreamId: upstream.id, owner, tokenId, keyEnvelope,
        createdAt: now, checkedAt: 0, state: "queued", model: prepared.model, size: prepared.size };
      this.save(job);
      return snapshot(job);
    } finally {
      const count = (this.submitting.get(owner) ?? 1) - 1;
      if (count) this.submitting.set(owner, count);
      else this.submitting.delete(owner);
    }
  }

  /** Serialise reads and cancellation; never let a stale poll overwrite a cancelled job. */
  private serial(id: string, operation: () => Promise<HordeJob>): Promise<HordeJob> {
    const previous = this.pending.get(id) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(operation);
    this.pending.set(id, work);
    void work.finally(() => { if (this.pending.get(id) === work) this.pending.delete(id); }).catch(() => {});
    return work;
  }

  get(id: string, owner: string, signal?: AbortSignal): Promise<HordeJob> {
    return this.serial(id, async () => {
      const job = this.find(id, owner);
      if (terminal(job) || this.now() - job.checkedAt < POLL_MS) return snapshot(job);
      const key = this.options.secrets.decrypt(job.keyEnvelope);
      let check: Record<string, unknown>;
      try { check = await this.request(`/generate/check/${job.upstreamId}`, key, { signal }); }
      catch (error) {
        if (error instanceof HordeError && error.statusCode === 404) {
          this.finish(job, "failed", "AI Horde 上游任务已过期；没有重新提交或扣除新任务额度");
          return snapshot(job);
        }
        throw error;
      }
      job.checkedAt = this.now();
      for (const field of ["queue_position", "wait_time"] as const) {
        if (typeof check[field] === "number" && Number.isFinite(check[field])) job[field] = Math.max(0, check[field] as number);
      }
      if (check.faulted === true) this.finish(job, "failed", "AI Horde 工作节点生成失败");
      else if (check.done === true) {
        const result = await this.request(`/generate/status/${job.upstreamId}`, key, { signal });
        const generations = result.generations;
        const first = Array.isArray(generations) ? generations[0] as Record<string, unknown> | undefined : undefined;
        if (!first || first.censored === true || typeof first.img !== "string") {
          this.finish(job, "failed", first?.censored ? "AI Horde 安全过滤器已拦截该图片" : "AI Horde 未返回图片数据");
        } else {
          job.result = this.saveImage(job, first.img);
          this.finish(job, "completed");
        }
      } else {
        job.state = Number(check.processing) > 0 ? "processing" : "queued";
        this.save(job);
      }
      return snapshot(job);
    });
  }

  cancel(id: string, owner: string): Promise<HordeJob> {
    return this.serial(id, async () => {
      const job = this.find(id, owner);
      if (terminal(job)) return snapshot(job);
      try {
        await this.request(`/generate/status/${job.upstreamId}`, this.options.secrets.decrypt(job.keyEnvelope), { method: "DELETE" });
      } catch (error) {
        if (!(error instanceof HordeError && error.statusCode === 404)) throw error;
      }
      this.finish(job, "cancelled");
      return snapshot(job);
    });
  }

  async wait(id: string, owner: string, signal?: AbortSignal, timeoutMs = 150_000): Promise<HordeJob> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      while (true) {
        const job = await this.get(id, owner, combined);
        if (job.state === "completed") return job;
        if (terminal(job)) throw new HordeError(job.error ?? "AI Horde 任务已取消", 502);
        await delay(POLL_MS, undefined, { signal: combined });
      }
    } catch (error) {
      if (signal?.aborted) throw new HordeError("AI Horde 请求已取消", 499, "horde_cancelled");
      if (deadline.aborted) throw new HordeError(`AI Horde 仍在排队；任务 ${id} 已保留，请通过异步查询继续，不要重复提交`, 504, "horde_pending");
      throw error;
    }
  }

  private saveImage(job: StoredJob, base64: string): ImageGenResult & { url: string } {
    // r2=false asks for inline bytes. Never follow a worker-supplied URL (SSRF).
    if (!base64 || base64.length > 22 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4) {
      throw new HordeError("AI Horde 返回了无效或过大的 base64 图片");
    }
    const bytes = Buffer.from(base64, "base64");
    const ext = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "png"
      : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" ? "webp"
      : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? "jpg" : null;
    if (!ext) throw new HordeError("AI Horde 返回的内容不是 PNG/WebP/JPEG 图片");
    const imagesDir = join(this.options.dataDir, "images");
    mkdirSync(imagesDir, { recursive: true });
    const fileName = `${job.id}.${ext}`;
    const path = join(imagesDir, fileName);
    writeFileSync(path, bytes);
    return { path, fileName, bytes: bytes.length, model: job.model, size: job.size,
      url: `/api/image/files/${encodeURIComponent(fileName)}` };
  }
}
