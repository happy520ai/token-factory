import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  sourcemap: false,
  logLevel: "error",
};

await build({
  ...common,
  entryPoints: ["apps/desktop/server-entry.ts"],
  outfile: "apps/desktop/dist/server.cjs",
});

await build({
  ...common,
  entryPoints: ["apps/server/src/main.ts"],
  outfile: "apps/server/dist/server.cjs",
});
