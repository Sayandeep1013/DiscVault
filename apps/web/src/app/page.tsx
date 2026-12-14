"use client";

import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { FileEntry } from "@/lib/db";
import Navbar from "@/components/Navbar";
import FileCard from "@/components/FileCard";
import UploadModal from "@/components/UploadModal";

export default function LibraryPage() {
  const router = useRouter();
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [search, setSearch] = useState("");
  const [notConfigured, setNotConfigured] = useState(false);
  const [scanInfo, setScanInfo] = useState<{ messagesScanned: number; manifestsFound: number; errors: number } | null>(null);

  // Auth gate — redirect to /login if not signed in
  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d: { authenticated?: boolean; hasVault?: boolean }) => {
        if (!d.authenticated) {
          router.replace("/login");
        } else if (!d.hasVault) {
          // no bot server and no vault channel yet
          router.replace("/setup");
        }
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  const fetchFiles = useCallback(async (bustCache = false) => {
    setLoading(true);
    setError(null);
    try {
      if (bustCache) {
        // Re-import from Discord (picks up CLI uploads and friends' files)
        const sync = await fetch("/api/files/sync", { method: "POST" });
        if (sync.ok) setScanInfo(await sync.json() as { messagesScanned: number; manifestsFound: number; errors: number });
      }
      const res = await fetch("/api/files");
      if (res.status === 404) { setNotConfigured(true); setLoading(false); return; }
      if (res.status === 503) {
        // DB waking up — retry once after 2 seconds
        await new Promise((r) => setTimeout(r, 2000));
        const retry = await fetch("/api/files");
        if (!retry.ok) throw new Error("Server temporarily unavailable. Please refresh.");
        const retryData = await retry.json() as { files: FileEntry[]; error?: string };
        if (retryData.error) throw new Error(retryData.error);
        setFiles(retryData.files);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { files: FileEntry[]; error?: string };
      if (data.error) throw new Error(data.error);
      setFiles(data.files);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void fetchFiles(); }, [fetchFiles]);

  const filtered = files.filter(
    (f) =>
      f.title.toLowerCase().includes(search.toLowerCase()) ||
      f.originalFilename.toLowerCase().includes(search.toLowerCase()) ||
      f.fileId.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar onUploadClick={() => setShowUpload(true)} />

      <main className="flex-1 relative z-10 px-5 sm:px-8 py-8 max-w-7xl mx-auto w-full">
        <div className="flex flex-wrap items-end justify-between mb-8 gap-4 border-b border-blueprint-border pb-4">
          <div>
            <h1 className="lettering text-4xl font-semibold leading-none text-blueprint-cyan">Your vault</h1>
            {!loading && !error && !notConfigured && (
              <p className="text-blueprint-muted text-sm mt-2">
                {files.length} file{files.length !== 1 ? "s" : ""} kept in your Discord server
                {scanInfo && scanInfo.errors > 0 && (
                  <span className="text-yellow-400"> ({scanInfo.errors} could not be read from Discord)</span>
                )}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <label className="sr-only" htmlFor="file-search">Search files</label>
            <input
              id="file-search"
              type="search"
              placeholder="Search by name or ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="bg-transparent border-b border-blueprint-border text-blueprint-cyan text-sm px-1 py-1.5 w-56 outline-none focus:border-blueprint-cyan placeholder:text-blueprint-muted"
            />
            <button
              onClick={() => void fetchFiles(true)}
              className="lettering px-3 py-1.5 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
              title="Look for files added from other devices or the command-line tool"
            >
              Refresh
            </button>
          </div>
        </div>

        {notConfigured && (
          <div className="blueprint-panel p-8 max-w-lg">
            <h2 className="lettering text-2xl font-semibold text-blueprint-cyan mb-2">Connect a Discord server first</h2>
            <p className="text-blueprint-muted text-sm mb-5">
              DiscVault keeps your files in a Discord server you own. Connect one to start uploading.
            </p>
            <a
              href="/settings"
              className="lettering inline-block px-5 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors"
            >
              Open settings
            </a>
          </div>
        )}

        {loading && !notConfigured && (
          <div className="flex flex-col items-center justify-center py-24 gap-4" role="status">
            <div className="w-9 h-9 rounded-full border border-blueprint-cyanFaint border-t-blueprint-cyan animate-spin" />
            <div className="text-blueprint-muted text-sm">Loading your files</div>
          </div>
        )}

        {error && !notConfigured && (
          <div className="blueprint-panel p-6 max-w-2xl border-red-400" role="alert">
            <h2 className="lettering text-xl font-semibold text-red-400 mb-1">Your files could not be loaded</h2>
            <p className="text-red-300 text-sm">{error}</p>
            {error.includes("403") || error.includes("Read Message History") ? (
              <p className="mt-2 text-yellow-400 text-sm">
                To fix it: in Discord, open the manifests channel, Edit Channel, Permissions, and allow Read Message History for your bot.
              </p>
            ) : null}
            <button
              onClick={() => void fetchFiles(true)}
              className="lettering mt-4 px-4 py-1.5 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
            >
              Try again
            </button>
          </div>
        )}

        {!loading && !error && !notConfigured && files.length === 0 && (
          <div className="blueprint-panel p-10 max-w-xl mx-auto text-center">
            <h2 className="lettering text-2xl font-semibold text-blueprint-cyan mb-2">Nothing here yet</h2>
            <p className="text-blueprint-muted text-sm mb-6">
              Upload a file and it is split into pieces and kept in your Discord server. Files of any size work.
            </p>
            <div className="flex gap-3 justify-center">
              <button
                onClick={() => setShowUpload(true)}
                className="lettering px-5 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors"
              >
                Upload your first file
              </button>
              <button
                onClick={() => void fetchFiles(true)}
                className="lettering px-4 py-2 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
              >
                Refresh
              </button>
            </div>
          </div>
        )}

        {!loading && filtered.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
            {filtered.map((f) => (
              <FileCard
                key={f.fileId}
                manifest={f}
                onDeleted={(id) => setFiles((prev) => prev.filter((x) => x.fileId !== id))}
              />
            ))}
          </div>
        )}

        {!loading && files.length > 0 && filtered.length === 0 && (
          <p className="text-center py-12 text-blueprint-muted text-sm">
            No files match &quot;{search}&quot;
          </p>
        )}
      </main>

      {showUpload && (
        <UploadModal
          onClose={() => setShowUpload(false)}
          onDone={(allOk) => {
            // Keep the window open when something failed, so its message stays readable
            if (allOk) setShowUpload(false);
            void fetchFiles(true);
          }}
        />
      )}
    </div>
  );
}
