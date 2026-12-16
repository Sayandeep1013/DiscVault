import type { ReactNode } from "react";
import { DriveClient } from "./DriveClient";

/**
 * The drive: "/" and every /drive/... address. It lives in this layout, not in the pages, so
 * opening another folder (a new URL) keeps the app, its cache and any uploads running; the pages
 * under it are empty.
 */
export default function DriveLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <DriveClient />
      {children}
    </>
  );
}
