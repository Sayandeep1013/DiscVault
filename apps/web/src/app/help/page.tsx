import type { Metadata } from "next";
import { HelpContent } from "./HelpContent";

export const metadata: Metadata = { title: "Help · DiscVault" };

export default function HelpPage() {
  return <HelpContent />;
}
