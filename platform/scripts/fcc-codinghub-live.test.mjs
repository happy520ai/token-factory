import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const FCC_BASE = "http://127.0.0.1:8082";
const GATEWAY_BASE = "http://127.0.0.1:8480";
const FCC_CONFIG_DIR = join(homedir(), ".fcc");
const PROVIDER_ID = "custom_f0b6b8191e1642d6a82388c053b02cb3";
const GATEWAY_MODEL = "magpie/tokenrouter/deepseek/deepseek-v4.1-flash-1017-free";
const FCC_MODEL = `${PROVIDER_ID}/${GATEWAY_MODEL}`;

function fccToken() {
  const env = readFileSync(join(FCC_CONFIG_DIR, ".env"), "utf8");
  const token = env.match(/^ANTHROPIC_AUTH_TOKEN=(.+)$/m)?.[1]?.trim();
  assert.ok(token, "FCC API authentication token should be configured");
  assert.match(env, /^HOST=127\.0\.0\.1$/m, "FCC should bind to loopback only");
  assert.match(env, /^PROXY_AUTH_ENABLED=true$/m, "FCC proxy authentication should be enabled");
  return token;
}

function gatewayToken() {
  return readFileSync(join(FCC_CONFIG_DIR, "coding-hub-token.txt"), "utf8").trim();
}

async function json(response, label) {
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    assert.fail(`${label} should return JSON; received HTTP ${response.status}`);
  }
  assert.equal(response.status, 200, `${label} should return HTTP 200: ${JSON.stringify(value.error ?? value.detail ?? value)}`);
  return value;
}

test("FCC discovers Coding Hub chat models and routes a free-tier model through it", async () => {
  const clientToken = fccToken();
  const hubToken = gatewayToken();
  const models = await json(
    await fetch(`${FCC_BASE}/admin/api/models`, {
      headers: { Host: "127.0.0.1:8082" },
      signal: AbortSignal.timeout(15_000),
    }),
    "FCC model catalog",
  );
  assert.ok(models.models.includes(FCC_MODEL), "FCC should discover the selected Coding Hub model");

  const gatewayModels = await json(
    await fetch(`${GATEWAY_BASE}/gw/v1/models`, {
      headers: { authorization: `Bearer ${hubToken}` },
      signal: AbortSignal.timeout(15_000),
    }),
    "Coding Hub model catalog",
  );
  assert.ok(
    gatewayModels.data.some((model) => model.id === GATEWAY_MODEL),
    "Coding Hub should publish the selected free-tier model",
  );

  const response = await fetch(`${FCC_BASE}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": clientToken,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: FCC_MODEL,
      max_tokens: 600,
      messages: [{ role: "user", content: "请只回复：FCC 经 Coding Hub 调用成功" }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const result = await json(response, "FCC-to-Coding-Hub inference");
  assert.equal(result.stop_reason, "end_turn");
  assert.match(
    result.content?.find((block) => block.type === "text")?.text ?? "",
    /FCC 经 Coding Hub 调用成功/,
  );

  const sonnet = await json(
    await fetch(`${FCC_BASE}/v1/messages`, {
      method: "POST",
      headers: {
        "x-api-key": clientToken,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 600,
        messages: [{ role: "user", content: "请只回复：Sonnet 档位已路由" }],
      }),
      signal: AbortSignal.timeout(120_000),
    }),
    "FCC Claude Sonnet tier routing",
  );
  assert.equal(sonnet.stop_reason, "end_turn");
  assert.match(
    sonnet.content?.find((block) => block.type === "text")?.text ?? "",
    /Sonnet 档位已路由/,
  );
});
