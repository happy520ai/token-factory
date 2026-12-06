import { createHash, randomBytes, randomUUID } from "node:crypto";
/**
 * In-memory broker for the normal-login Arena browser relay.
 *
 * A platform owner (the bearer principal that called `connect`) gets one
 * relay-only credential. A local browser worker uses that credential to claim
 * a single prompt, explicitly confirm it, and return the raw upstream frames.
 * Nothing here talks to Arena, opens a browser, touches the filesystem or logs
 * credentials, prompts or frames.
 *
 * Every operation is scoped by the credential itself: the token hash resolves
 * to exactly one owner, so one worker can never claim, confirm, complete or
 * fail another owner's job. Credentials are stored only as SHA-256 digests and
 * all state lives in private fields, which keeps `JSON.stringify(relay)` and
 * `status()` free of prompts and tokens.
 */
const DEFAULT_JOB_TIMEOUT_MS = 180_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
const MAX_TIMER_MS = 24 * 60 * 60_000;
const MAX_OWNER_ID_LENGTH = 256;
const MAX_TOKEN_LENGTH = 256;
const MAX_PROMPT_CHARS = 100_000;
const MAX_FRAMES_BYTES = 2 * 1024 * 1024;
/** Canonical UUID shape; version/variant bits are deliberately not pinned. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Every message here is fixed; caller-controlled values are never interpolated. */
function relayError(code, message, status) {
    return new ArenaBrowserRelayError(code, message, status);
}
const invalidOptions = () => relayError("invalid_options", "Browser relay timer options must be integer milliseconds between 1 and 86400000", 500);
const invalidOwner = () => relayError("invalid_owner", "Invalid browser relay owner", 400);
const invalidRequest = () => relayError("invalid_request", "Invalid browser relay request", 400);
const sideEffectsRequired = () => relayError("side_effects_not_allowed", "Browser relay requires allowSideEffects: true", 400);
const invalidPrompt = () => relayError("invalid_prompt", "Browser relay prompt must be non-empty and at most 100000 characters", 400);
const unauthorized = () => relayError("unauthorized", "Browser relay credential is invalid or expired", 401);
const disconnected = () => relayError("disconnected", "Arena browser relay disconnected", 503);
const jobConflict = () => relayError("job_conflict", "Browser relay job state conflict", 409);
const notConfirmed = () => relayError("job_conflict", "Browser relay job has not been confirmed", 409);
const invalidResult = () => relayError("invalid_result", "Browser relay result is invalid", 400);
const framesTooLarge = () => relayError("payload_too_large", "Browser relay frames exceed the 2 MiB limit", 413);
const timedOut = () => relayError("timeout", "Arena browser relay request timed out", 504);
const aborted = () => relayError("aborted", "Arena browser relay request was cancelled", 499);
const credentialFailure = () => relayError("browser_relay_failed", "Browser relay could not issue a credential", 500);
/**
 * Worker-reported failure enum. Anything outside this map is collapsed to the
 * generic 502 below instead of reflecting attacker-controlled text.
 */
const FAILURES = new Map([
    ["verification_required", { message: "Arena verification is required", status: 403 }],
    ["upstream_error", { message: "Arena upstream request failed", status: 502 }],
    ["invalid_stream", { message: "Arena upstream stream was invalid", status: 502 }],
    ["disconnected", { message: "Arena browser relay disconnected", status: 503 }],
]);
function failureFor(code) {
    if (typeof code === "string") {
        const known = FAILURES.get(code);
        if (known)
            return relayError(code, known.message, known.status);
    }
    return relayError("browser_relay_failed", "Arena browser relay failed", 502);
}
function validOwnerId(value) {
    return typeof value === "string"
        && value.length > 0
        && value.length <= MAX_OWNER_ID_LENGTH
        && value.trim().length > 0;
}
function validToken(value) {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_TOKEN_LENGTH;
}
function validPrompt(value) {
    return typeof value === "string" && value.length <= MAX_PROMPT_CHARS && value.trim().length > 0;
}
function isAbortSignal(value) {
    if (value === null || typeof value !== "object")
        return false;
    const signal = value;
    return typeof signal.aborted === "boolean"
        && typeof signal.addEventListener === "function"
        && typeof signal.removeEventListener === "function";
}
/** Hash in the map instead of retaining or comparing plaintext credentials. */
function hashCredential(token) {
    return createHash("sha256").update(token, "utf8").digest("base64url");
}
function timerOption(value, fallback) {
    if (value === undefined)
        return fallback;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) {
        throw invalidOptions();
    }
    return value;
}
function isWellFormedUtf16(value) {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff))
                return false;
            index += 1;
        }
        else if (code >= 0xdc00 && code <= 0xdfff) {
            return false;
        }
    }
    return true;
}
/** Validates the completion envelope only; frames syntax belongs to the caller. */
function validateCompletion(payload) {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload))
        throw invalidResult();
    const { id, frames } = payload;
    if (typeof id !== "string" || !UUID_PATTERN.test(id))
        throw invalidResult();
    if (typeof frames !== "string" || frames.length === 0)
        throw invalidResult();
    if (frames.length > MAX_FRAMES_BYTES || Buffer.byteLength(frames, "utf8") > MAX_FRAMES_BYTES)
        throw framesTooLarge();
    if (!isWellFormedUtf16(frames))
        throw invalidResult();
    return { id, frames };
}
export class ArenaBrowserRelayError extends Error {
    code;
    status;
    constructor(code, message, status) {
        super(message);
        this.code = code;
        this.status = status;
        this.name = "ArenaBrowserRelayError";
    }
}
export class ArenaBrowserRelay {
    #timeoutMs;
    #sessionTtlMs;
    #now;
    /** token digest -> worker; the plaintext credential never lives here. */
    #workers = new Map();
    /** platform owner id -> at most one worker and one job. */
    #owners = new Map();
    constructor(options = {}) {
        if (options === null || typeof options !== "object" || Array.isArray(options))
            throw invalidOptions();
        this.#timeoutMs = timerOption(options.timeoutMs, DEFAULT_JOB_TIMEOUT_MS);
        this.#sessionTtlMs = timerOption(options.sessionTtlMs, DEFAULT_SESSION_TTL_MS);
        if (options.now !== undefined && typeof options.now !== "function")
            throw invalidOptions();
        this.#now = options.now ?? Date.now;
    }
    /** Issues a fresh 32-byte relay credential and invalidates the previous one. */
    connect(ownerId) {
        if (!validOwnerId(ownerId))
            throw invalidOwner();
        const existing = this.#refreshOwner(ownerId);
        // Replaying the same job to a replacement worker could double-submit it.
        if (existing?.job)
            throw jobConflict();
        if (existing?.worker)
            this.#retireWorker(existing, existing.worker);
        const owner = this.#owners.get(ownerId) ?? { ownerId, worker: null, job: null };
        const credential = this.#issueCredential();
        const expiresAt = this.#now() + this.#sessionTtlMs;
        const worker = {
            ownerId,
            tokenHash: credential.hash,
            expiresAt,
            timer: null,
        };
        owner.worker = worker;
        this.#owners.set(ownerId, owner);
        this.#workers.set(credential.hash, worker);
        const timer = setTimeout(() => this.#expireWorker(ownerId, worker), this.#sessionTtlMs);
        timer.unref();
        worker.timer = timer;
        return { token: credential.token, expiresAt };
    }
    /** Safe projection: never returns a token, prompt, job id or frames. */
    status(ownerId) {
        if (!validOwnerId(ownerId)) {
            return { connected: false, pending: false, submitted: false, expiresAt: null };
        }
        const owner = this.#refreshOwner(ownerId);
        if (!owner?.worker) {
            return { connected: false, pending: false, submitted: false, expiresAt: null };
        }
        return {
            connected: true,
            pending: owner.job !== null,
            submitted: owner.job?.confirmed === true,
            expiresAt: owner.worker.expiresAt,
        };
    }
    /** Returns the one queued job exactly once; later polls return null. */
    claim(token) {
        const owner = this.#authenticate(token);
        const job = owner.job;
        if (!job || job.claimed || job.settled)
            return null;
        job.claimed = true;
        return { id: job.id, prompt: job.prompt, deadline: job.deadline };
    }
    /** A confirmation is bound to exactly one live job; repeats are conflicts. */
    confirm(token, jobId) {
        const owner = this.#authenticate(token);
        const job = this.#requireJob(owner, jobId);
        if (job.confirmed)
            throw jobConflict();
        job.confirmed = true;
    }
    /** Resolves the request only after confirmation and validated upstream data. */
    complete(token, jobId, payload) {
        const owner = this.#authenticate(token);
        const job = this.#requireJob(owner, jobId);
        if (!job.confirmed)
            throw notConfirmed();
        const result = validateCompletion(payload);
        this.#settleJob(owner, job, null, result);
    }
    /** Rejects the live job with a fixed enum error, never caller text. */
    fail(token, jobId, code) {
        const owner = this.#authenticate(token);
        const job = this.#requireJob(owner, jobId);
        this.#settleJob(owner, job, failureFor(code));
    }
    /** Cancels any live job and removes this worker's credential. */
    disconnect(token) {
        if (!validToken(token))
            return;
        const worker = this.#workers.get(hashCredential(token));
        if (!worker)
            return;
        const owner = this.#owners.get(worker.ownerId);
        if (owner)
            this.#retireWorker(owner, worker);
        else if (this.#workers.get(worker.tokenHash) === worker)
            this.#workers.delete(worker.tokenHash);
    }
    /**
     * Queues one prompt for the connected browser. All validation happens before
     * any state is created, so invalid or pre-aborted calls cannot leak a job.
     */
    async request(ownerId, prompt, options) {
        if (!validOwnerId(ownerId))
            throw invalidOwner();
        if (options === null || typeof options !== "object" || Array.isArray(options) || options.allowSideEffects !== true) {
            throw sideEffectsRequired();
        }
        if (!validPrompt(prompt))
            throw invalidPrompt();
        const signal = options.signal;
        if (signal !== undefined) {
            if (!isAbortSignal(signal))
                throw invalidRequest();
            if (signal.aborted)
                throw aborted();
        }
        const owner = this.#refreshOwner(ownerId);
        if (!owner?.worker)
            throw disconnected();
        if (owner.job)
            throw jobConflict();
        const deadline = this.#now() + this.#timeoutMs;
        return new Promise((resolve, reject) => {
            const job = {
                id: randomUUID(),
                prompt,
                deadline,
                claimed: false,
                confirmed: false,
                settled: false,
                resolve,
                reject,
                timer: null,
                signal: undefined,
                onAbort: undefined,
            };
            owner.job = job;
            const timer = setTimeout(() => {
                if (job.settled)
                    return;
                this.#settleJob(owner, job, timedOut());
            }, this.#timeoutMs);
            timer.unref();
            job.timer = timer;
            if (signal) {
                const onAbort = () => this.#settleJob(owner, job, aborted());
                job.signal = signal;
                job.onAbort = onAbort;
                try {
                    signal.addEventListener("abort", onAbort, { once: true });
                }
                catch {
                    this.#settleJob(owner, job, invalidRequest());
                    return;
                }
                if (signal.aborted)
                    this.#settleJob(owner, job, aborted());
            }
        });
    }
    #issueCredential() {
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const token = randomBytes(32).toString("base64url");
            const hash = hashCredential(token);
            if (!this.#workers.has(hash))
                return { token, hash };
        }
        throw credentialFailure();
    }
    #authenticate(token) {
        if (!validToken(token))
            throw unauthorized();
        const worker = this.#workers.get(hashCredential(token));
        if (!worker)
            throw unauthorized();
        const owner = this.#refreshOwner(worker.ownerId);
        if (!owner || owner.worker !== worker)
            throw unauthorized();
        return owner;
    }
    #requireJob(owner, jobId) {
        if (typeof jobId !== "string" || owner.job === null || owner.job.id !== jobId)
            throw jobConflict();
        return owner.job;
    }
    /**
     * Applies injected-clock expiry before every operation. A dead session wins
     * over a job only after the job's own deadline has been given priority.
     */
    #refreshOwner(ownerId) {
        const owner = this.#owners.get(ownerId);
        if (!owner)
            return undefined;
        const now = this.#now();
        const job = owner.job;
        if (job && now >= job.deadline)
            this.#settleJob(owner, job, timedOut());
        const worker = owner.worker;
        if (worker && now >= worker.expiresAt)
            this.#retireWorker(owner, worker);
        return this.#owners.get(ownerId);
    }
    #expireWorker(ownerId, worker) {
        worker.timer = null;
        if (this.#workers.get(worker.tokenHash) !== worker)
            return;
        const owner = this.#owners.get(ownerId);
        if (!owner || owner.worker !== worker) {
            this.#workers.delete(worker.tokenHash);
            return;
        }
        // The wall-clock timer is authoritative even when tests freeze the clock;
        // #refreshOwner additionally enforces an advanced injected clock.
        this.#retireWorker(owner, worker);
    }
    #retireWorker(owner, worker) {
        if (worker.timer !== null) {
            clearTimeout(worker.timer);
            worker.timer = null;
        }
        if (this.#workers.get(worker.tokenHash) === worker)
            this.#workers.delete(worker.tokenHash);
        // A late timer for an already-replaced worker must not touch the new one.
        if (owner.worker !== worker)
            return;
        owner.worker = null;
        if (owner.job)
            this.#settleJob(owner, owner.job, disconnected());
        if (owner.worker === null && owner.job === null && this.#owners.get(owner.ownerId) === owner) {
            this.#owners.delete(owner.ownerId);
        }
    }
    /**
     * Single settlement path: clears the timer and prompt reference, detaches the
     * abort listener, frees the owner slot and only then resolves or rejects.
     */
    #settleJob(owner, job, error, result) {
        if (job.settled)
            return;
        job.settled = true;
        if (job.timer !== null) {
            clearTimeout(job.timer);
            job.timer = null;
        }
        const signal = job.signal;
        const onAbort = job.onAbort;
        job.signal = undefined;
        job.onAbort = undefined;
        if (signal && onAbort) {
            try {
                signal.removeEventListener("abort", onAbort);
            }
            catch {
                // A foreign signal must never prevent cleanup or settlement.
            }
        }
        job.prompt = "";
        job.claimed = false;
        job.confirmed = false;
        if (owner.job === job)
            owner.job = null;
        if (owner.worker === null && this.#owners.get(owner.ownerId) === owner) {
            this.#owners.delete(owner.ownerId);
        }
        if (error)
            job.reject(error);
        else
            job.resolve(result);
    }
}
//# sourceMappingURL=arena-browser-relay.js.map