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

/**
 * Session-scoped quota refusals: `session_turn_limit_exceeded` and friends.
 *
 * These arrive as HTTP 400, which the rule above deliberately never fails
 * over — a malformed request really does fail the same way everywhere. A turn
 * cap is different: it is a property of *this conversation on this account*,
 * so another account serving the identical payload succeeds. Treating it as an
 * ordinary 4xx is what made a long session die mid-task with no recourse.
 */
export function isSessionTurnLimit(code: string | undefined): boolean {
  if (!code) return false;
  const key = code.toLowerCase();
  return key.includes("turn_limit") || key.includes("session_limit");
}

/**
 * Engines that strip the provider code still name the cap in the message
 * (Magpie's chat-completions wrapper sends `code: null` on the session-mapped
 * slow path, with the refusal text verbatim). These phrasings are the upstream's
 * own turn-cap template, so they cannot fire on ordinary 400s.
 *
 * Two shapes live here, both payload-scoped on this home (2026-11-25): the
 * retired 20-user-turn cap said 「已满 N 轮对话」, and the live 100-model-turn cap
 * says 「模型已回复 N 轮」 / "N model turns" with a /compact suggestion. In the
 * payload the model's replies are assistant items, so shrinking the replayed
 * history fixes both — the trim counts user anchors only.
 */
export function isTurnLimitMessage(message: string | undefined): boolean {
  if (!message) return false;
  return /已满\s*\d+\s*轮|已回复\s*\d+\s*轮|has reached\s+\d+\s+(?:model\s+)?turns|start a new session|run \/compact/i.test(message);
}
