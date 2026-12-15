import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Tests against a real Postgres (test/integration). They need DATABASE_URL set
// to a local server and are skipped without one. CI runs them with a
// postgres:16 service container: pnpm --filter @discvault/web test:pg
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["test/integration/**/*.pg.test.ts"],
    environment: "node",
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
