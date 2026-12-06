import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

// playwright-core 1.58.2 lazily requires chromium-bidi for Chromium BiDi
// (channel "bidi-*"), but does not declare it as a dependency in this install.
// The platform launches Chromium over CDP only, and the portable server/desktop
// bundles ship no node_modules, so an unresolved BiDi import must not break the
// build. Prefer the real package when installed; otherwise inject a stub that
// fails loudly only if a BiDi channel is actually requested.
const BIDI_SPECIFIERS = [
  "chromium-bidi/lib/cjs/bidiMapper/BidiMapper",
  "chromium-bidi/lib/cjs/cdp/CdpConnection",
];

export const BIDI_FALLBACK_MESSAGE =
  "Chromium BiDi is not bundled: the chromium-bidi package is not installed. This build supports CDP only; install chromium-bidi and rebuild to use channel \"bidi-*\".";

const BIDI_FALLBACK_SOURCE = `
const message = ${JSON.stringify(BIDI_FALLBACK_MESSAGE)};
function unavailable() { throw new Error(message); }
class MapperCdpConnection { constructor() { unavailable(); } }
module.exports = { BidiServer: { createAndStart: unavailable }, MapperCdpConnection };
`;

const requireFromHere = createRequire(import.meta.url);
const missingBidi = new Set(BIDI_SPECIFIERS.filter((specifier) => {
  try { requireFromHere.resolve(specifier); return false; } catch { return true; }
}));

export const bidiFallbackActive = missingBidi.size > 0;

// playwright-core uses this directory only to classify stack frames as its own.
// A single-file bundle has no playwright package layout at runtime, so pin a
// marker that cannot match any deployed frame instead of a build-machine path.
const CORE_DIR_PLACEHOLDER = "<bundled-playwright-core>";

function playwrightBundleShims() {
  return {
    name: "playwright-bundle-shims",
    setup(build) {
      // playwright-core locates its own package.json relative to the installed
      // module layout. A single-file bundle in the portable ZIP or Docker image
      // has no such ancestor, so pin the value at build time.
      build.onLoad({ filter: /playwright-core[\\/]lib[\\/]server[\\/]utils[\\/]nodePlatform\.js$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        const lookup = 'import_path.default.dirname(require.resolve("../../../package.json"))';
        if (!source.includes(lookup)) throw new Error(`unexpected playwright-core layout: ${args.path}`);
        return {
          contents: source.replace(lookup, JSON.stringify(CORE_DIR_PLACEHOLDER)),
          loader: "js",
        };
      });
      if (!missingBidi.size) return;
      console.log("[build] chromium-bidi not installed; stubbing playwright-core's unused BiDi imports (CDP launching is unaffected)");
      for (const specifier of missingBidi) {
        const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({ path: specifier, namespace: "chromium-bidi-unavailable" }));
      }
      build.onLoad({ filter: /.*/, namespace: "chromium-bidi-unavailable" }, () => ({ contents: BIDI_FALLBACK_SOURCE, loader: "js" }));
    },
  };
}

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  banner: {
    js: `/*!\nleak-check: https://github.com/garinasset/leak-check\n${readFileSync(new URL("../tools/leak-check/LICENSE", import.meta.url), "utf8").trim()}\n*/`,
  },
  plugins: [playwrightBundleShims()],
  sourcemap: false,
  logLevel: "error",
};

export async function bundleServer(options) {
  await build({ ...common, ...options });
}

export async function buildServerBundles() {
  await bundleServer({
    entryPoints: ["apps/desktop/server-entry.ts"],
    outfile: "apps/desktop/dist/server.cjs",
  });

  await bundleServer({
    entryPoints: ["apps/server/src/main.ts"],
    outfile: "apps/server/dist/server.cjs",
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildServerBundles();
