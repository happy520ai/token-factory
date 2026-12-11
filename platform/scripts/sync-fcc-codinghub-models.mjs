import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PLATFORM_DIR = dirname(SCRIPT_DIR);
const HUB_BASE = (process.env.CODING_HUB_BASE || "http://127.0.0.1:8480").replace(/\/$/, "");
const FCC_BASE = (process.env.FCC_BASE || "http://127.0.0.1:8082").replace(/\/$/, "");
const PROVIDER_ID = process.env.FCC_CODING_HUB_PROVIDER_ID || "custom_f0b6b8191e1642d6a82388c053b02cb3";
const TOKEN_FILE = process.env.CODING_HUB_TOKEN_FILE || join(homedir(), ".fcc", "coding-hub-token.txt");
const hubToken = readFileSync(TOKEN_FILE, "utf8").trim();
assert.ok(hubToken, `Coding Hub token is empty: ${TOKEN_FILE}`);

async function request(base, pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(base === FCC_BASE ? { Host: new URL(FCC_BASE).host } : {}),
      ...(options.headers || {}),
    },
    signal: options.signal || AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${pathname} returned non-JSON HTTP ${response.status}`);
  }
  assert.equal(response.status, 200, `${pathname}: ${JSON.stringify(value.error ?? value.detail ?? value)}`);
  return value;
}

const hubCatalog = await request(HUB_BASE, "/gw/v1/models", {
  headers: { authorization: `Bearer ${hubToken}` },
});
const modelIds = [...new Set(
  (hubCatalog.data || [])
    .filter((model) => !model.kind || model.kind === "chat")
    .map((model) => model.id)
    .filter((id) => typeof id === "string" && id.trim()),
)].sort();
assert.ok(modelIds.length > 0, "Coding Hub returned no chat models; FCC catalog was not changed");

const config = await request(FCC_BASE, "/admin/api/config");
const provider = config.custom_providers?.find((item) => item.provider_id === PROVIDER_ID);
assert.ok(provider, `FCC custom provider ${PROVIDER_ID} does not exist`);
assert.equal(provider.base_url, `${HUB_BASE}/gw/v1`, "FCC provider points to a different gateway; refusing to update it");

const update = await request(FCC_BASE, "/admin/api/config/apply", {
  method: "POST",
  body: JSON.stringify({
    custom_provider: {
      action: "update",
      provider_id: PROVIDER_ID,
      values: { model_ids: modelIds },
    },
  }),
});
assert.equal(update.applied, true, "FCC rejected the model catalog update");

const updated = await request(FCC_BASE, "/admin/api/models");
const prefix = `${PROVIDER_ID}/`;
const discovered = (updated.models || []).filter((id) => id.startsWith(prefix));
assert.equal(discovered.length, modelIds.length, "FCC model catalog did not match the Coding Hub chat catalog");
console.log(JSON.stringify({
  provider: provider.display_name,
  gateway: provider.base_url,
  chatModels: modelIds.length,
  discoveredByFcc: discovered.length,
  excludedNonChat: (hubCatalog.data || []).filter((model) => model.kind && model.kind !== "chat").length,
}, null, 2));
