"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { VaultMark } from "@/components/Blueprint";

interface User {
  username: string;
  hasBotConfig: boolean;
}

interface NavbarProps {
  onUploadClick: () => void;
}

export default function Navbar({ onUploadClick }: NavbarProps) {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { authenticated?: boolean; username?: string; hasBotConfig?: boolean } | null) => {
        if (d?.authenticated) setUser({ username: d.username ?? "", hasBotConfig: d.hasBotConfig ?? false });
      })
      .catch(() => null);
  }, []);

  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  };

  return (
    <nav className="relative z-20 border-b border-blueprint-border bg-blueprint-navy/80 backdrop-blur-[2px] px-5 sm:px-8 py-3 flex items-center justify-between gap-4">
      <Link href="/" className="flex items-center gap-3 text-blueprint-cyan">
        <VaultMark size={30} />
        <span className="lettering text-2xl font-semibold leading-none">DiscVault</span>
      </Link>

      <div className="flex items-center gap-2 sm:gap-3">
        <button
          onClick={onUploadClick}
          className="lettering px-4 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors"
        >
          Upload files
        </button>
        <Link
          href="/settings"
          className="lettering px-3 py-2 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
        >
          Settings
        </Link>
        {user ? (
          <div className="flex items-center gap-3">
            <span className="text-blueprint-muted text-sm hidden md:block">@{user.username}</span>
            <button
              onClick={() => void logout()}
              className="lettering px-3 py-2 text-sm text-blueprint-muted hover:text-blueprint-cyan transition-colors"
            >
              Sign out
            </button>
          </div>
        ) : (
          <Link
            href="/login"
            className="lettering px-3 py-2 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
          >
            Sign in
          </Link>
        )}
      </div>
    </nav>
  );
}
