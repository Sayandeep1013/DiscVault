import "@discvault/ui/styles.css";
import "@discvault/screens/styles.css";
import "./app.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import type { Transfer } from "@discvault/drive";
import { TauriBackend } from "./TauriBackend";

declare global {
  interface Window {
    /** Set by the shell's CI build only (cargo feature `test-hooks`). */
    __DISCVAULT_TEST_HOOKS__?: boolean;
    /** CI only: hands paths to the same handler an Explorer drop reaches. */
    __discvaultTest?: {
      drop(paths: string[]): void;
      events(): string[];
      /** The page's DriveBackend, so the e2e tests call its methods as the screens do. */
      backend: TauriBackend;
      /** Every transfer event the screens got, oldest first. */
      transfers(): Transfer[];
    };
  }
}

const backend = new TauriBackend();

if (window.__DISCVAULT_TEST_HOOKS__) {
  const transfers: Transfer[] = [];
  backend.subscribe((e) => {
    if (e.type === "transfer" && transfers.length < 10_000) transfers.push(e.transfer);
  });
  // Playwright can't make a native drop over CDP; this enters the same path
  // (TauriBackend.dispatchDrop -> the open folder's drop handler in DriveApp -> upload(paths)).
  window.__discvaultTest = {
    drop: (paths) => backend.dispatchDrop({ type: "drop", paths }),
    // every engine event this page got, for "nothing arrives while idle"
    events: () => backend.received.slice(),
    backend,
    transfers: () => transfers.slice(),
  };
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App backend={backend} />
    </StrictMode>,
  );
}
