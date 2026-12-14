import type { Metadata } from "next";
import { Barlow, Barlow_Condensed, IBM_Plex_Mono } from "next/font/google";
import "./globals.css";

const body = Barlow({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-body", display: "swap" });
const draft = Barlow_Condensed({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-draft", display: "swap" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-mono", display: "swap" });

export const metadata: Metadata = {
  title: "DiscVault",
  description: "Large file archive over Discord",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${body.variable} ${draft.variable} ${mono.variable}`}>
      <body className="min-h-screen relative z-10 font-sans" suppressHydrationWarning>{children}</body>
    </html>
  );
}
