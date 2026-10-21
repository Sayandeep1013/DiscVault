import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: false,
  sourcemap: true,
  clean: true,
  target: "node18",
  banner: {
    js: "#!/usr/bin/env node",
  },
  external: ["better-sqlite3"],
  // Workspace packages are bundled in so the published CLI is a single package
  noExternal: [/^@discvault\//],
});
