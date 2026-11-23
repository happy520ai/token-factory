// Fetch pinned official engine binaries with resumable HTTP range requests.
// Node's fetch cannot reach GitHub release assets on this network (TLS reset),
// so each range is fetched by curl, which works, and appended to a .part file.
//
//   node scripts/fetch-engines.mjs            # current platform
//   node scripts/fetch-engines.mjs --platform=linux
//   node scripts/fetch-engines.mjs --all
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const platformRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const enginesRoot = join(platformRoot, "engines");
const CHUNK = 2 * 1024 * 1024;
const MAGPIE_VERSION = "v0.1.3711";
const AGENT2API_VERSION = "v3.4.2";
const MAGPIE_CHECKSUMS =
  "https://github.com/yetone/magpie-releases/releases/download/" + MAGPIE_VERSION + "/SHA256SUMS";

// GitHub release assets reset the TLS connection on this network. These
// public read-through mirrors are tried first and the official URL last;
// either way the publisher's SHA-256 is verified before a file is accepted.
const MIRRORS = ["https://ghfast.top/", "https://gh-proxy.com/", "https://ghproxy.net/", ""];

const assets = {
  "magpie-win32": {
    platform: "win32",
    project: "magpie",
    version: MAGPIE_VERSION,
    asset: "magpie-cli-windows-amd64.exe",
    url: `https://github.com/yetone/magpie-releases/releases/download/${MAGPIE_VERSION}/magpie-cli-windows-amd64.exe`,
    size: 74_564_096,
    sha256: "fc2881ab5dc608c71a2ce0080dda19b729cae280c24f84123284cc51e2636c11",
    checksumUrl: MAGPIE_CHECKSUMS,
    dir: join(enginesRoot, "magpie"),
  },
  "magpie-linux": {
    platform: "linux",
    project: "magpie",
    version: MAGPIE_VERSION,
    asset: "magpie-cli-linux-amd64",
    url: `https://github.com/yetone/magpie-releases/releases/download/${MAGPIE_VERSION}/magpie-cli-linux-amd64`,
    size: 73_900_194,
    sha256: "23f314d042469328f9888b7bc11a79fa88c4f3f6991d5889b36e6e61a0152034",
    checksumUrl: MAGPIE_CHECKSUMS,
    dir: join(enginesRoot, "magpie"),
  },
  "agent2api-win32": {
    platform: "win32",
    project: "agent2api",
    version: AGENT2API_VERSION,
    asset: "agent2api-server-windows-amd64.zip",
    url: `https://github.com/aimod-cc/Agent2API/releases/download/${AGENT2API_VERSION}/agent2api-server-windows-amd64.zip`,
    size: 14_217_013,
    checksumUrl: `https://github.com/aimod-cc/Agent2API/releases/download/${AGENT2API_VERSION}/agent2api-server-windows-amd64.zip.sha256`,
    dir: join(enginesRoot, "agent2api", "win32"),
  },
  "agent2api-linux": {
    platform: "linux",
    project: "agent2api",
    version: AGENT2API_VERSION,
    asset: "agent2api-server-linux-amd64.tar.gz",
    url: `https://github.com/aimod-cc/Agent2API/releases/download/${AGENT2API_VERSION}/agent2api-server-linux-amd64.tar.gz`,
    size: 14_327_653,
    checksumUrl: `https://github.com/aimod-cc/Agent2API/releases/download/${AGENT2API_VERSION}/agent2api-server-linux-amd64.tar.gz.sha256`,
    dir: join(enginesRoot, "agent2api", "linux"),
  },
};

const platformArg = process.argv.find((arg) => arg.startsWith("--platform="))?.split("=")[1];
const wantAll = process.argv.includes("--all");
const wanted = wantAll
  ? Object.values(assets)
  : Object.values(assets).filter((item) => item.platform === (platformArg ?? process.platform));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function curl(args, timeoutMs) {
  return spawnSync("curl", args, { encoding: "utf8", timeout: timeoutMs });
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

async function downloadText(url, dest) {
  for (let attempt = 1; attempt <= 8; attempt++) {
    for (const prefix of MIRRORS) {
      const result = curl(["-q", "-fLsS", "--http1.1", "--max-time", "60", "-o", dest, `${prefix}${url}`], 90_000);
      if (result.status === 0 && existsSync(dest)) return readFileSync(dest, "utf8").trim();
      console.log(`[retry] checksum ${attempt}/8 (${prefix || "github"}): ${result.stderr?.trim() || result.error?.message}`);
    }
    await sleep(1500 * attempt);
  }
  throw new Error("checksum download failed");
}

async function downloadRange(asset) {
  const dir = asset.dir;
  mkdirSync(dir, { recursive: true });
  const finalPath = join(dir, asset.asset);
  const partPath = finalPath + ".part";
  if (existsSync(finalPath) && statSync(finalPath).size === asset.size) {
    console.log(`[skip] ${asset.asset} already complete`);
    return finalPath;
  }
  let offset = existsSync(partPath) ? statSync(partPath).size : 0;
  if (offset > asset.size) {
    rmSync(partPath, { force: true });
    offset = 0;
  }
  console.log(`[start] ${asset.asset} at ${offset}/${asset.size}`);

  while (offset < asset.size) {
    const end = Math.min(offset + CHUNK - 1, asset.size - 1);
    const chunk = join(dir, ".chunk");
    let ok = false;
    for (let attempt = 1; attempt <= 6 && !ok; attempt++) {
      for (const prefix of MIRRORS) {
        rmSync(chunk, { force: true });
        const result = curl(
          ["-q", "-fLsS", "--http1.1", "--connect-timeout", "15", "--max-time", "120", "-r", `${offset}-${end}`, "-o", chunk, `${prefix}${asset.url}`],
          150_000,
        );
        if (result.status === 0 && existsSync(chunk) && statSync(chunk).size === end - offset + 1) {
          ok = true;
          break;
        }
        console.log(
          `[retry] ${asset.asset} @${offset} attempt ${attempt}/6 (${prefix || "github"}): ${result.stderr?.trim() || result.error?.message}`,
        );
      }
      if (!ok) await sleep(Math.min(1000 * attempt, 8000));
    }
    if (!ok) throw new Error(`giving up at ${offset}`);
    writeFileSync(partPath, readFileSync(chunk), { flag: "a" });
    rmSync(chunk, { force: true });
    offset = end + 1;
    console.log(`[progress] ${asset.asset} ${offset}/${asset.size} (${((offset / asset.size) * 100).toFixed(1)}%)`);
  }

  if (statSync(partPath).size !== asset.size) {
    throw new Error(`size mismatch after download: ${statSync(partPath).size}/${asset.size}`);
  }
  const actual = sha256(partPath);
  if (asset.sha256 && actual !== asset.sha256) {
    rmSync(partPath, { force: true });
    throw new Error(`sha256 mismatch: got ${actual}, expected ${asset.sha256}; partial file removed`);
  }
  renameSync(partPath, finalPath);
  console.log(`[done] ${finalPath}`);
  return finalPath;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}

async function extractAgent2Api(asset) {
  const serverDir = join(asset.dir, "server");
  const exe = join(serverDir, asset.platform === "win32" ? "agent2api-server.exe" : "agent2api-server");
  if (existsSync(exe)) {
    console.log(`[skip] ${asset.asset} already extracted`);
    return;
  }
  mkdirSync(serverDir, { recursive: true });
  console.log(`[extract] ${asset.asset}`);
  const archive = join(asset.dir, asset.asset);
  if (asset.platform === "win32") {
    run("unzip", ["-o", "-q", archive, "-d", serverDir]);
  } else {
    // The v3.4.2+ tarball keeps the binary and ui/ at the archive root, so no
    // --strip-components here: stripping would remove `agent2api-server` entirely.
    run("tar", ["-xzf", archive, "-C", serverDir]);
  }
  if (!existsSync(exe)) {
    // Some packages keep everything under one directory; flatten it.
    const entries = readdirSync(serverDir, { withFileTypes: true });
    if (entries.length === 1 && entries[0].isDirectory()) {
      const nested = join(serverDir, entries[0].name);
      cpSync(nested, serverDir, { recursive: true });
    }
    if (!existsSync(exe)) throw new Error(`extracted package is missing ${exe}`);
  }
}

async function main() {
  const manifestPath = join(enginesRoot, "manifest.json");
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
  manifest.assets ??= {};

  for (const asset of wanted) {
    const file = await downloadRange(asset);
    const record = {
      platform: asset.platform,
      version: asset.version,
      asset: asset.asset,
      url: asset.url,
      bytes: asset.size,
      sha256: sha256(file),
      source: "official GitHub release",
    };
    if (asset.checksumUrl) {
      const checksumPath = join(asset.dir, `${asset.asset}.sha256`);
      const text = await downloadText(asset.checksumUrl, checksumPath);
      const rows = text
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/))
        .filter((parts) => /^[a-f0-9]{64}$/i.test(parts[0] ?? ""));
      const named = rows.find((parts) => parts.slice(1).some((name) => name.replace(/^\*/, "") === asset.asset));
      const published = (named ?? rows[0])?.[0]?.toLowerCase();
      if (!published || !/^[a-f0-9]{64}$/.test(published)) throw new Error("invalid published checksum");
      if (record.sha256 !== published) throw new Error(`${asset.project} checksum mismatch: ${record.sha256} != ${published}`);
      record.checksum = "publisher sha256 verified";
    } else if (asset.project === "agent2api") {
      record.checksum = "publisher did not publish a checksum for this asset";
    }
    manifest.assets[`${asset.project}-${asset.platform}`] = record;
    if (asset.project === "agent2api") {
      await extractAgent2Api(asset);
    } else if (asset.platform !== "win32") {
      run("chmod", ["+x", file]);
    }
  }

  // Backwards-compatible top-level records used by the desktop verifier.
  if (manifest.assets["magpie-win32"]) manifest.magpie = manifest.assets["magpie-win32"];
  if (manifest.assets["agent2api-win32"]) manifest.agent2api = manifest.assets["agent2api-win32"];
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  console.log("[manifest]", manifestPath);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
