import "@discvault/ui/styles.css";
import "@discvault/screens/styles.css";
import "../site/site.css";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "DiscVault",
  description: "Your files, kept in pieces on Discord",
};

export const viewport: Viewport = {
  themeColor: "#2b2bc4",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
