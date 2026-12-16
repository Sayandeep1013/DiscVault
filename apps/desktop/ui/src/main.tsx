import "@discvault/ui/styles.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { TauriBackend } from "./TauriBackend";

declare global {
  interface Window {
    /** Set by the shell's CI build only (cargo feature `test-hooks`). */
    __DISCVAULT_TEST_HOOKS__?: boolean;
    /** CI only: hands paths to the same handler an Explorer drop reaches. */
    __discvaultTest?: { drop(paths: string[]): void };
  }
}

const backend = new TauriBackend();

if (window.__DISCVAULT_TEST_HOOKS__) {
  // Playwright can't make a native drop over CDP; this enters the same path
  // (TauriBackend.dispatchDrop -> App's drop handler -> upload(paths)).
  window.__discvaultTest = { drop: (paths) => backend.dispatchDrop({ type: "drop", paths }) };
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App backend={backend} />
    </StrictMode>,
  );
}
