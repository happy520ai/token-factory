/**
 * Cross-engine model catalog.
 *
 * The hub fronts two independent engines with separate account stores, so the
 * same logical model can exist on both sides under different names
 * (`glm-5.3` on Agent2API vs `zcode/GLM-5.3` on Magpie). Clients however send
 * bare model names, and picking an engine by prefix alone meant most requests
 * never reached the fleet that could serve them.
 *
 * This module normalises both catalogs into one lookup and orders the
 * candidates so a request can be routed to whichever engine actually carries
 * the model — and, when both do, to the side with more accounts behind it.
 */

export type EngineId = "magpie" | "agent2api";

export interface EngineCandidate {
  engine: EngineId;
  /** Model name exactly as that engine expects it (namespace included). */
  model: string;
}

/** Case- and punctuation-insensitive key: `GLM-5.3`, `glm-5.3`, `glm53` match. */
export function modelKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Magpie namespaces its catalog by provider (`zcode/GLM-5.3`); the last path
 * segment is the model people actually ask for. Agent2API ids are already bare.
 */
export function catalogName(engine: EngineId, id: string): string {
  return engine === "magpie" ? (id.split("/").pop() ?? id) : id;
}

/**
 * Best-first ordering. Capacity wins: when both engines carry a model, the one
 * with more enabled accounts takes the request, because that is where the
 * accounts that can accept it live. Ties fall back to the configured default
 * engine so the admin's preference still decides.
 */
export function orderCandidates(
  candidates: EngineCandidate[],
  accountCounts: Record<EngineId, number>,
  defaultEngine: EngineId,
): EngineCandidate[] {
  return [...candidates].sort((left, right) => {
    const delta = (accountCounts[right.engine] ?? 0) - (accountCounts[left.engine] ?? 0);
    if (delta !== 0) return delta;
    if (left.engine === defaultEngine) return -1;
    if (right.engine === defaultEngine) return 1;
    return 0;
  });
}

/**
 * Only these outcomes justify silently trying the next engine. Everything else
 * (401/403 credentials, other 4xx request problems) would fail identically on
 * the peer, and retrying there would just move the bill.
 */
export function shouldFailover(status: number): boolean {
  return status === 404 || status === 429 || status >= 500;
}
