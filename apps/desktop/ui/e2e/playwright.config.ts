import { defineConfig } from "@playwright/test";

// Drives the real DiscVaultNext.exe (the CI build with cargo feature
// test-hooks) over WebView2's DevTools protocol (ARCHITECTURE §6.2). No
// browser is downloaded: the app's own WebView2 is the browser.
export default defineConfig({
  testDir: ".",
  testMatch: /.*\.spec\.ts$/,
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  outputDir: "../test-results",
  reporter: [["list"], ["html", { open: "never", outputFolder: "../e2e-report" }]],
});
