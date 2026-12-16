import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.{ts,tsx}"],
    // The owner's laptop: never more than two workers (CI is free to use more via the CLI flag).
    maxWorkers: 2,
    css: false,
  },
});
