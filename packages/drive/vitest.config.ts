import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The owner's laptop: never more than two workers.
    maxWorkers: 2,
  },
});
