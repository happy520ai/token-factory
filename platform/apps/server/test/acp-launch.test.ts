import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpLauncher, readNuwaxCredential } from "../src/acp-launch.js";

/** 造一个像 Nuwax 桌面包的目录：dist/index.js + vendor/nuwax-harness/<版本>/。 */
function fixture(options: { credential?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "acp-launch-"));
  const agentDir = join(root, "nuwax-harness-acp-ts");
  mkdirSync(join(agentDir, "dist"), { recursive: true });
  writeFileSync(join(agentDir, "dist", "index.js"), "// stub agent\n");
  mkdirSync(join(agentDir, "vendor", "nuwax-harness", "0.18.85"), { recursive: true });
  const harness = join(agentDir, "vendor", "nuwax-harness", "0.18.85", process.platform === "win32" ? "nuwax-harness.exe" : "nuwax-harness");
  writeFileSync(harness, "stub");
  const credentialPath = join(root, "nuwax-model.json");
  if (options.credential !== false) {
    writeFileSync(credentialPath, JSON.stringify({
      baseUrl: "https://nuwax-api.nuwao.com/api/proxy/model/300431",
      modelId: "300431",
      model: "deepseek-v4.1-flash-1017",
      modelName: "DeepSeek-V4.1-Flash-ali",
      protocol: "anthropic",
      apiKey: "ak-test-0123456789abcdef",
    }));
  }
  return {
    root,
    agentDir,
    harness,
    credentialPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("launcher 把凭证映射成 NUWAX_* 环境并自动找到 vendored harness", () => {
  const f = fixture();
  try {
    const launcher = createAcpLauncher(
      { PLATFORM_ACP_AGENT: join(f.agentDir, "dist", "index.js"), PLATFORM_ACP_CREDENTIAL: f.credentialPath },
      f.root,
    );
    assert.equal(launcher.harnessPath, f.harness);
    const spec = launcher.launch("owner", { workspace: join(f.root, "work") });
    assert.equal(spec.env.NUWAX_BASE_URL, "https://nuwax-api.nuwao.com/api/proxy/model/300431");
    assert.equal(spec.env.NUWAX_API_PROTOCOL, "anthropic");
    assert.equal(spec.env.NUWAX_API_KEY, "ak-test-0123456789abcdef");
    assert.equal(spec.env.NUWAX_MODEL, "deepseek-v4.1-flash-1017");
    assert.equal(spec.env.CODEX_PATH, f.harness);
    assert.equal(spec.args[0], join(f.agentDir, "dist", "index.js"));
  } finally {
    f.cleanup();
  }
});

test("launcher 允许显式覆盖协议，非法协议报错", () => {
  const f = fixture();
  try {
    const agent = join(f.agentDir, "dist", "index.js");
    const launcher = createAcpLauncher(
      { PLATFORM_ACP_AGENT: agent, PLATFORM_ACP_CREDENTIAL: f.credentialPath, NUWAX_API_PROTOCOL: "openai" },
      f.root,
    );
    assert.equal(launcher.launch("owner", { workspace: f.root }).env.NUWAX_API_PROTOCOL, "openai");
    const bad = createAcpLauncher(
      { PLATFORM_ACP_AGENT: agent, PLATFORM_ACP_CREDENTIAL: f.credentialPath, NUWAX_API_PROTOCOL: "gemini" },
      f.root,
    );
    assert.throws(() => bad.launch("owner", { workspace: f.root }), /只能是 openai 或 anthropic/);
  } finally {
    f.cleanup();
  }
});

test("缺凭证或 Agent 时给出可读原因，而不是崩在 spawn", () => {
  const f = fixture({ credential: false });
  try {
    const launcher = createAcpLauncher(
      { PLATFORM_ACP_AGENT: join(f.agentDir, "dist", "index.js"), PLATFORM_ACP_CREDENTIAL: f.credentialPath },
      f.root,
    );
    assert.throws(() => launcher.launch("owner", { workspace: f.root }), /读不到 Nuwax 模型凭证/);
    const missing = createAcpLauncher(
      { PLATFORM_ACP_AGENT: join(f.root, "nope.js"), PLATFORM_ACP_CREDENTIAL: f.credentialPath },
      f.root,
    );
    assert.throws(() => missing.launch("owner", { workspace: f.root }), /ACP Agent 不存在/);
  } finally {
    f.cleanup();
  }
});

test("readNuwaxCredential 校验必填字段", () => {
  const f = fixture();
  try {
    assert.equal(readNuwaxCredential(f.credentialPath).modelId, "300431");
    writeFileSync(f.credentialPath, JSON.stringify({ baseUrl: "x", modelId: "1", apiKey: "k" }));
    assert.throws(() => readNuwaxCredential(f.credentialPath), /缺字段 model/);
  } finally {
    f.cleanup();
  }
});
