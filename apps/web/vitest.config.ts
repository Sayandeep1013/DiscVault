import { configDefaults, defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  // tsconfig keeps JSX for Next ("preserve"); tests compile it themselves to render pages
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    // Real-Postgres tests run on their own: vitest.integration.config.ts (pnpm test:pg)
    exclude: [...configDefaults.exclude, "test/integration/**"],
    environment: "node",
    // Node workers only, two at most (keeps CI and any local run light)
    pool: "forks",
    poolOptions: { forks: { minForks: 1, maxForks: 2 } },
  },
});
