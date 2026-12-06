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
export declare function modelKey(name: string): string;
/**
 * Magpie namespaces its catalog by provider (`zcode/GLM-5.3`); the last path
 * segment is the model people actually ask for. Agent2API ids are already bare.
 */
export declare function catalogName(engine: EngineId, id: string): string;
/**
 * Best-first ordering. Capacity wins: when both engines carry a model, the one
 * with more enabled accounts takes the request, because that is where the
 * accounts that can accept it live. Ties fall back to the configured default
 * engine so the admin's preference still decides.
 */
export declare function orderCandidates(candidates: EngineCandidate[], accountCounts: Record<EngineId, number>, defaultEngine: EngineId): EngineCandidate[];
/**
 * Only these outcomes justify silently trying the next engine. Everything else
 * (401/403 credentials, other 4xx request problems) would fail identically on
 * the peer, and retrying there would just move the bill.
 */
export declare function shouldFailover(status: number): boolean;
/**
 * Session-scoped quota refusals: `session_turn_limit_exceeded` and friends.
 *
 * These arrive as HTTP 400, which the rule above deliberately never fails
 * over — a malformed request really does fail the same way everywhere. A turn
 * cap is different: it is a property of *this conversation on this account*,
 * so another account serving the identical payload succeeds. Treating it as an
 * ordinary 4xx is what made a long session die mid-task with no recourse.
 */
export declare function isSessionTurnLimit(code: string | undefined): boolean;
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
export declare function isTurnLimitMessage(message: string | undefined): boolean;
