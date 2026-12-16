import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const here = fileURLToPath(new URL(".", import.meta.url));

// The screens gallery: every drive screen on FakeBackend. Built as ONE self-contained HTML file
// (scripts, styles and fonts inlined), so the CI artifact opens straight from disk.
export default defineConfig({
  root: here,
  base: "./",
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: fileURLToPath(new URL("../dist-gallery", import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      onwarn(warning, warn) {
        // Every module starts with "use client" for Next; Rollup warns about it. Harmless.
        if (warning.code === "MODULE_LEVEL_DIRECTIVE") return;
        warn(warning);
      },
    },
  },
  server: { port: 5178, strictPort: false },
});
