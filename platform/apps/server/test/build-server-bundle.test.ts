import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BIDI_FALLBACK_MESSAGE, bidiFallbackActive, bundleServer } from "../../../scripts/build-server-bundle.mjs";

const platformRoot = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));

function scratch() {
  const directory = mkdtempSync(join(tmpdir(), "coding-hub-bundle-test-"));
  return { directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

interface ProbeConfig {
  platformRoot: string;
  dataDir: string;
  enginesDir: string;
  logsDir: string;
  uiDist: string;
}

function cleanPlatformEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("PLATFORM_")) env[key] = value;
  }
  return { ...env, ...extra };
}

async function bundleConfigProbe(directory: string): Promise<string> {
  const outfile = join(directory, "platform", "apps", "server", "dist", "server.cjs");
  mkdirSync(dirname(outfile), { recursive: true });
  await bundleServer({
    stdin: {
      contents: [
        `import { loadConfig } from ${JSON.stringify(join(platformRoot, "apps", "server", "src", "config.ts"))};`,
        "process.stdout.write(JSON.stringify(loadConfig()));",
      ].join("\n"),
      resolveDir: platformRoot,
      sourcefile: "config-probe.ts",
      loader: "ts",
    },
    outfile,
  });
  return outfile;
}

function runConfigProbe(outfile: string, cwd: string, env: NodeJS.ProcessEnv): ProbeConfig {
  const result = spawnSync(process.execPath, [outfile], { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as ProbeConfig;
}

test("server bundle resolves playwright-core without an installed chromium-bidi", async () => {
  const { directory, cleanup } = scratch();
  try {
    const outfile = join(directory, "server.cjs");
    await bundleServer({ entryPoints: [join(platformRoot, "apps", "server", "src", "main.ts")], outfile });
    const code = readFileSync(outfile, "utf8");
    assert.ok(code.includes(readFileSync(join(platformRoot, "tools", "leak-check", "LICENSE"), "utf8").trim()));
    assert.ok(code.includes("https://github.com/garinasset/leak-check"));
    assert.doesNotMatch(code, /require\(["']chromium-bidi\//);
    if (bidiFallbackActive) assert.ok(code.includes(BIDI_FALLBACK_MESSAGE));
    const checked = spawnSync(process.execPath, ["--check", outfile], { encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
  } finally {
    cleanup();
  }
});

test("bundled playwright-core still exposes the CDP launcher", async () => {
  const { directory, cleanup } = scratch();
  try {
    const outfile = join(directory, "playwright-smoke.cjs");
    await bundleServer({
      stdin: {
        contents: [
          'import { chromium } from "playwright-core";',
          "export const executablePath = chromium.executablePath();",
          "export const launch = typeof chromium.launch;",
        ].join("\n"),
        resolveDir: platformRoot,
        sourcefile: "playwright-smoke.ts",
        loader: "ts",
      },
      outfile,
    });
    const loaded = createRequire(import.meta.url)(outfile) as { executablePath: unknown; launch: unknown };
    assert.equal(typeof loaded.executablePath, "string");
    assert.equal(loaded.launch, "function");
  } finally {
    cleanup();
  }
});

test("BiDi fallback fails explicitly instead of a module-not-found error", { skip: !bidiFallbackActive }, async () => {
  const { directory, cleanup } = scratch();
  try {
    const outfile = join(directory, "bidi-fallback.cjs");
    await bundleServer({
      stdin: {
        contents: [
          'import { BidiServer } from "chromium-bidi/lib/cjs/bidiMapper/BidiMapper";',
          'import { MapperCdpConnection } from "chromium-bidi/lib/cjs/cdp/CdpConnection";',
          "export const start = () => BidiServer.createAndStart();",
          "export const connect = () => new MapperCdpConnection();",
        ].join("\n"),
        resolveDir: platformRoot,
        sourcefile: "bidi-fallback.ts",
        loader: "ts",
      },
      outfile,
    });
    const loaded = createRequire(import.meta.url)(outfile) as { start: () => unknown; connect: () => unknown };
    assert.throws(() => loaded.start(), { message: BIDI_FALLBACK_MESSAGE });
    assert.throws(() => loaded.connect(), { message: BIDI_FALLBACK_MESSAGE });
  } finally {
    cleanup();
  }
});

test("bundled config derives the platform root from its module location, not the cwd", async () => {
  const { directory, cleanup } = scratch();
  try {
    const outfile = await bundleConfigProbe(directory);
    const unrelatedCwd = join(directory, "unrelated-cwd");
    mkdirSync(unrelatedCwd, { recursive: true });
    const expectedRoot = resolve(directory, "platform");

    const fromUnrelatedCwd = runConfigProbe(outfile, unrelatedCwd, cleanPlatformEnv());
    assert.equal(fromUnrelatedCwd.platformRoot, expectedRoot);
    assert.equal(fromUnrelatedCwd.dataDir, join(expectedRoot, "data"));
    assert.equal(fromUnrelatedCwd.enginesDir, join(expectedRoot, "engines"));
    assert.equal(fromUnrelatedCwd.logsDir, join(expectedRoot, "data", "logs"));
    assert.equal(fromUnrelatedCwd.uiDist, join(expectedRoot, "packages", "ui", "dist"));

    // The reported failure ran the bundle with the platform directory as cwd,
    // where a cwd-relative three-level ascent escapes to the volume root.
    const fromPlatformCwd = runConfigProbe(outfile, platformRoot, cleanPlatformEnv());
    assert.equal(fromPlatformCwd.platformRoot, expectedRoot);
  } finally {
    cleanup();
  }
});

test("bundled config honors PLATFORM_ROOT and directory overrides", async () => {
  const { directory, cleanup } = scratch();
  try {
    const outfile = await bundleConfigProbe(directory);
    const cwd = join(directory, "unrelated-cwd");
    mkdirSync(cwd, { recursive: true });
    const root = join(directory, "explicit-root");

    const fromRoot = runConfigProbe(outfile, cwd, cleanPlatformEnv({ PLATFORM_ROOT: root }));
    assert.equal(fromRoot.platformRoot, resolve(root));
    assert.equal(fromRoot.dataDir, join(resolve(root), "data"));
    assert.equal(fromRoot.enginesDir, join(resolve(root), "engines"));
    assert.equal(fromRoot.uiDist, join(resolve(root), "packages", "ui", "dist"));

    const dataDir = join(directory, "data-override");
    const enginesDir = join(directory, "engines-override");
    const uiDist = join(directory, "ui-override");
    const overridden = runConfigProbe(
      outfile,
      cwd,
      cleanPlatformEnv({
        PLATFORM_ROOT: root,
        PLATFORM_DATA_DIR: dataDir,
        PLATFORM_ENGINES_DIR: enginesDir,
        PLATFORM_UI_DIR: uiDist,
      }),
    );
    assert.equal(overridden.platformRoot, resolve(root));
    assert.equal(overridden.dataDir, resolve(dataDir));
    assert.equal(overridden.enginesDir, resolve(enginesDir));
    assert.equal(overridden.uiDist, resolve(uiDist));
    assert.equal(overridden.logsDir, join(resolve(dataDir), "logs"));
  } finally {
    cleanup();
  }
});
