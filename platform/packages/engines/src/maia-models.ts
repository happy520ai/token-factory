/**
 * MAIA's selectable model catalog, transcribed from the web client's own
 * list (chunk `247847`). Two lists matter and they are not the same:
 *
 * - `available_llm` (the Supabase enum, 24 entries) is what the *database*
 *   accepts; it is the union of everything ever selectable.
 * - the catalog below is what the *model picker* offers right now, with the
 *   hosting region (`de` vs `eu`) and size group the UI groups by.
 *
 * The picker list is the safer default for `models()`: a model that has been
 * retired from the picker can still be accepted by the enum, but one that the
 * picker shows is guaranteed selectable. `retired` keeps the second mapping
 * (name-only aliases the client still resolves) visible for diagnostics.
 */

export interface MaiaModel {
  id: string;
  name: string;
  /** Coarse size group the picker uses: large / standard / small. */
  group: "large" | "standard" | "small";
  /** Hosting region the model is pinned to; `de` models are EU-hosted. */
  hosting: "de" | "eu";
  /** Model offers a thinking variant selectable via `effort`. */
  thinking: boolean;
  isNew?: boolean;
}

const RAW: Array<[string, string, MaiaModel["group"], boolean, boolean, boolean]> = [
  // [id, display name, group, hosting de, isNew, thinking]
  ["gemini-4-carbon", "Gemini 4 Carbon", "large", false, true, false],
  ["claude-opus-5-5-thinking", "Claude Opus 5.5", "large", false, true, true],
  ["gpt-6.2-sol", "GPT-6.2 Sol", "large", false, true, false],
  ["gpt-6.2-astra", "GPT-6.2 Astra", "large", false, true, false],
  ["claude-sonnet-5-5-thinking", "Claude Sonnet 5.5", "standard", false, true, true],
  ["gpt-5.6-terra", "GPT-5.6 Terra", "standard", false, false, false],
  ["glm-5.3", "GLM 5.3", "standard", true, false, false],
  ["gemini-4-neon", "Gemini 4 Neon", "standard", false, true, false],
  ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "standard", true, false, false],
  ["qwen-3.8", "Qwen 3.8", "standard", true, false, false],
  ["claude-haiku-5-5", "Claude Haiku 5.5", "small", false, true, false],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", "small", false, true, false],
  ["gemini-2.5-pro", "Gemini 2.5 Pro", "small", false, false, false],
  ["gpt-4.1", "GPT-4.1", "small", false, false, false],
  ["kolibri-1", "Kolibri 1", "small", true, true, false],
  ["gpt-6-luna", "GPT-6 Luna", "small", false, true, false],
  ["gpt-5.6-luna", "GPT-5.6 Luna", "small", false, false, false],
  ["gemini-3.5-flash-lite-thinking", "Gemini 3.5 Flash Lite", "small", false, false, true],
  ["gpt-4.1-mini", "GPT-4.1 mini", "small", false, false, false],
  ["gpt-4.1-nano", "GPT-4.1 nano", "small", false, false, false],
  ["gemma-4", "Gemma 4", "small", true, false, false],
  ["mistral-4", "Mistral 4", "small", true, false, false],
];

export const MAIA_MODELS: MaiaModel[] = RAW.map(([id, name, group, de, isNew, thinking]) => ({
  id,
  name,
  group,
  hosting: de ? "de" : "eu",
  thinking,
  ...(isNew ? { isNew: true } : {}),
}));

/**
 * Ids the picker resolves by name only (no catalog entry). Kept so a caller
 * asking for one of these gets a readable name instead of the raw id.
 */
export const MAIA_RETIRED_MODEL_NAMES: Record<string, string> = {
  "claude-opus-5": "Claude Opus 5",
  "gemini-3.5-flash-thinking": "Gemini 3.5 Flash",
  "gemini-4-argon": "Gemini 4 Argon",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-5.6-sol": "GPT-5.6 Sol",
};

/** Reasoning effort levels; MAIA calls this `effort`, values are its own. */
export const MAIA_EFFORTS = ["low", "standard", "high", "maximum"] as const;
export type MaiaEffort = (typeof MAIA_EFFORTS)[number];

export const MAIA_DEFAULT_MODEL = "gpt-6.2-sol";

export function maiaModelName(id: string): string {
  return MAIA_MODELS.find((model) => model.id === id)?.name ?? MAIA_RETIRED_MODEL_NAMES[id] ?? id;
}
