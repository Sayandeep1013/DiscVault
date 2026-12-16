import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The desktop webview. Tauri embeds dist/ in DiscVaultNext.exe (crates/shell,
// tauri.conf.json build.frontendDist) and serves it on its own protocol, so
// everything is local: no CDN, fonts bundled (ARCHITECTURE §1.2).
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // WebView2 is evergreen Chromium
    target: "chrome110",
    // the bundle-size check reads real file sizes
    reportCompressedSize: false,
    rollupOptions: {
      onwarn(warning, warn) {
        // Every @discvault/ui module starts with "use client" for Next; Rollup warns about it. Harmless.
        if (warning.code === "MODULE_LEVEL_DIRECTIVE") return;
        warn(warning);
      },
    },
  },
});
