import { readFileSync } from "node:fs";
import type { FastifyReply, FastifyRequest } from "fastify";
import { authenticateGateway } from "./auth.js";
import { gatewayEndpoint, gatewayError, rawBody } from "./gateway.js";
import { hordeOwner, isHordeModel, HordeError, type HordeInput } from "./image-horde.js";
import type { PlatformService } from "./service.js";

/** Only AI Horde models are intercepted; all existing image providers keep their route. */
export async function handleHordeGateway(request: FastifyRequest, reply: FastifyReply, service: PlatformService): Promise<boolean> {
  const endpoint = gatewayEndpoint(request);
  const jobPath = /^\/v1\/images\/jobs\/([\w-]+)$/.exec(endpoint);
  const generating = endpoint === "/v1/images/generations" && request.method === "POST";
  if (!generating && !(jobPath && ["GET", "DELETE"].includes(request.method))) return false;
  let input: HordeInput = {};
  if (generating) {
    try {
      const parsed: unknown = JSON.parse(rawBody(request).toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      input = parsed as HordeInput;
    } catch { return false; }
    if (!isHordeModel(input.model)) return false;
  }
  const principal = authenticateGateway(request, service);
  if (!principal) {
    gatewayError(reply, 401, "Missing or invalid platform token", "invalid_api_key");
    return true;
  }
  const owner = hordeOwner(principal);
  const started = Date.now();
  let submittedId: string | undefined;
  const abort = new AbortController();
  const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
  reply.raw.on("close", onClose);
  reply.header("cache-control", "no-store");
  try {
    if (jobPath) {
      const job = request.method === "DELETE"
        ? await service.hordeImages.cancel(jobPath[1]!, owner)
        : await service.hordeImages.get(jobPath[1]!, owner, abort.signal);
      // File preview URLs require admin authentication; gateway clients use inline data instead.
      const result = job.result ? { fileName: job.result.fileName, bytes: job.result.bytes, model: job.result.model,
        size: job.result.size, b64_json: readFileSync(job.result.path).toString("base64") } : undefined;
      reply.send({ job: { ...job, result } });
      return true;
    }
    const job = await service.hordeImages.submit(input, owner, principal.id, abort.signal);
    submittedId = job.id;
    reply.header("x-image-job-id", job.id);
    const prefer = String(request.headers.prefer ?? "");
    if (prefer.split(",").some((part) => part.trim().toLowerCase() === "respond-async")) {
      reply.code(202).send({ id: job.id, status: job.state, job, status_url: `/gw/v1/images/jobs/${job.id}` });
      return true;
    }
    const completed = await service.hordeImages.wait(job.id, owner, abort.signal);
    if (!completed.result) throw new HordeError("AI Horde 未返回图片数据");
    reply.send({ created: Math.floor(Date.now() / 1000), model: completed.model, size: completed.size,
      data: [{ b64_json: readFileSync(completed.result.path).toString("base64") }] });
  } catch (error) {
    if (submittedId && abort.signal.aborted) {
      // Explicit disconnect cancels paid work; synchronous wait expiry keeps its ID resumable.
      await service.hordeImages.cancel(submittedId, owner).catch(() => {});
    }
    const failure = error instanceof HordeError ? error : new HordeError("AI Horde 图片请求失败");
    if (generating && !submittedId) service.store.recordGatewayRequest({ ts: started, tokenId: principal.id,
      engine: "direct", model: String(input.model ?? ""), status: failure.statusCode, ms: Date.now() - started, stream: false });
    if (!reply.raw.destroyed) gatewayError(reply, failure.statusCode, failure.message, failure.code);
  } finally {
    reply.raw.removeListener("close", onClose);
  }
  return true;
}
