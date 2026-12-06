import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const platformRoot = fileURLToPath(new URL("../", import.meta.url));
const tests = [
  "smart-route",
  "model-fallback",
  "model-performance",
  "routing-observations",
  "magpie-observations",
  "service-model-fallback",
  "model-performance-service",
  "smart-route-discovery",
  "gateway-smart-route-process",
  "gateway-smart-route-http",
  "gateway-model-fallback-http",
];

await build({
  absWorkingDir: platformRoot,
  entryPoints: [
    ...tests.map((name) => `apps/server/test/${name}.test.ts`),
    "apps/server/test/fixtures/smart-route-process-worker.ts",
  ],
  outbase: "apps/server/test",
  outdir: "apps/server/dist/smart-route-tests",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  packages: "external",
  sourcemap: true,
  plugins: [{
    name: "bundle-workspace-source",
    setup(build) {
      // Workspace exports are TypeScript; only third-party packages stay external.
      build.onResolve({ filter: /^@coding-hub\/(core|engines)$/ }, ({ path }) => ({
        path: fileURLToPath(new URL(`../packages/${path.split("/")[1]}/src/index.ts`, import.meta.url)),
      }));
    },
  }],
});
