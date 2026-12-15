"use client";

import { useEffect, useState, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import type { FileEntry } from "@/lib/db";
import Navbar from "@/components/Navbar";
import FileCard from "@/components/FileCard";
import UploadModal from "@/components/UploadModal";
import {
  Breadcrumb, FolderGrid, JoinServerPanel, MoveRenameDialog, ServerHeader, ServerRail, type RailServer,
} from "@/components/Servers";
import { OTHER_FILES, allFolders, filesOfServer, folderView, inviteCodeFrom, railServers, searchFiles, uploadTargets } from "@/lib/catalogue";

const quietButton =
  "lettering px-3 py-1.5 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors";

export default function LibraryPage() {
  const router = useRouter();
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [servers, setServers] = useState<RailServer[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [path, setPath] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [showJoin, setShowJoin] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [notConfigured, setNotConfigured] = useState(false);
  const [scanInfo, setScanInfo] = useState<{ messagesScanned: number; manifestsFound: number; errors: number } | null>(null);
  const [editing, setEditing] = useState<FileEntry | null>(null);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Auth gate — redirect to /login if not signed in
  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d: { authenticated?: boolean; hasVault?: boolean; hasServers?: boolean }) => {
        if (!d.authenticated) {
          router.replace("/login");
        } else if (!d.hasVault && !d.hasServers) {
          // no bot server, no vault channel and no server joined yet
          router.replace("/setup");
        }
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  // ?server=<id>: open that server (after joining one, for instance)
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("server");
    if (id) setSelected(id);
  }, []);

  const loadServers = useCallback(async () => {
    const res = await fetch("/api/v2/servers");
    if (!res.ok) return;
    const data = (await res.json()) as { servers?: RailServer[] };
    if (Array.isArray(data.servers)) setServers(data.servers);
  }, []);

  const fetchFiles = useCallback(async (bustCache = false) => {
    setLoading(true);
    setError(null);
    try {
      if (bustCache) {
        // Re-import from Discord (picks up CLI uploads and friends' files)
        const sync = await fetch("/api/files/sync", { method: "POST" });
        if (sync.ok) setScanInfo(await sync.json() as { messagesScanned: number; manifestsFound: number; errors: number });
      }
      // In parallel with the files, but in place before them: otherwise every
      // file would show under "Other files" until the servers arrive
      const serversLoaded = loadServers().catch(() => {});
      const res = await fetch("/api/files");
      if (res.status === 404) { setNotConfigured(true); setLoading(false); return; }
      if (res.status === 503) {
        // DB waking up — retry once after 2 seconds
        await new Promise((r) => setTimeout(r, 2000));
        const retry = await fetch("/api/files");
        if (!retry.ok) throw new Error("Server temporarily unavailable. Please refresh.");
        const retryData = await retry.json() as { files: FileEntry[]; error?: string };
        if (retryData.error) throw new Error(retryData.error);
        await serversLoaded;
        setFiles(retryData.files);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { files: FileEntry[]; error?: string };
      if (data.error) throw new Error(data.error);
      await serversLoaded;
      setFiles(data.files);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [loadServers]);

  useEffect(() => { void fetchFiles(); }, [fetchFiles]);

  const rail = useMemo(() => railServers(servers, files), [servers, files]);
  const current = rail.find((s) => s.id === selected) ?? rail[0] ?? null;
  const serverFiles = useMemo(() => (current ? filesOfServer(files, current.id, servers) : files), [files, current, servers]);
  const view = useMemo(() => folderView(serverFiles, path), [serverFiles, path]);
  const searching = search.trim().length > 0;
  const shown = searching ? searchFiles(serverFiles, search) : view.files;

  const openServer = (id: string) => {
    setSelected(id);
    setPath("");
    setSearch("");
    const url = new URL(window.location.href);
    url.searchParams.set("server", id);
    window.history.replaceState(null, "", url);
  };

  const openFolder = (p: string) => {
    setPath(p);
    setSearch("");
  };

  const join = (value: string) => {
    const code = inviteCodeFrom(value);
    if (!code) {
      setJoinError("That doesn't look like an invite link. It ends in /join/ and 12 letters and numbers.");
      return;
    }
    router.push(`/join/${code}`);
  };

  const saveEdit = async (title: string, folder: string) => {
    if (!editing) return;
    setSaving(true);
    setEditError(null);
    try {
      const res = await fetch(`/api/v2/files/${encodeURIComponent(editing.fileId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, folder }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const cleanFolder = folder.split("/").map((s) => s.trim()).filter(Boolean).join("/");
      setFiles((prev) => prev.map((f) => (f.fileId === editing.fileId ? { ...f, title: title.trim(), _folder: cleanFolder } : f)));
      setEditing(null);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar onUploadClick={() => setShowUpload(true)} />

      <div className="flex-1 flex flex-col md:flex-row relative z-10 w-full">
        {!notConfigured && (rail.length > 0 || !loading) && (
          <ServerRail servers={rail} selected={current?.id ?? null} onSelect={openServer} onJoin={() => { setShowJoin(true); setJoinError(null); }} />
        )}

        <main className="flex-1 min-w-0 px-5 sm:px-8 py-8 max-w-7xl mx-auto w-full">
          {showJoin && <JoinServerPanel onSubmit={join} onClose={() => setShowJoin(false)} error={joinError} />}

          <div className="flex flex-col gap-4 mb-8 border-b border-blueprint-border pb-4">
            {current ? (
              <ServerHeader server={current} settingsHref={current.id === OTHER_FILES ? null : `/servers/${encodeURIComponent(current.id)}`} />
            ) : (
              <div>
                <h1 className="lettering text-4xl font-semibold leading-none text-blueprint-cyan">Your vault</h1>
                {!loading && !error && !notConfigured && (
                  <p className="text-blueprint-muted text-sm mt-2">
                    {files.length} file{files.length !== 1 ? "s" : ""} kept in your Discord server
                  </p>
                )}
              </div>
            )}
            {scanInfo && scanInfo.errors > 0 && (
              <p className="text-yellow-400 text-sm">{scanInfo.errors} could not be read from Discord</p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              {searching ? (
                <p className="lettering text-sm text-blueprint-cyanDim" aria-live="polite">
                  {shown.length} result{shown.length === 1 ? "" : "s"} in every folder
                </p>
              ) : (
                <Breadcrumb path={path} onOpen={openFolder} />
              )}
              <div className="flex items-center gap-2">
                <label className="sr-only" htmlFor="file-search">Search files</label>
                <input
                  id="file-search"
                  type="search"
                  placeholder="Search this server"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="bg-transparent border-b border-blueprint-border text-blueprint-cyan text-sm px-1 py-1.5 w-56 outline-none focus:border-blueprint-cyan placeholder:text-blueprint-muted"
                />
                <button
                  onClick={() => void fetchFiles(true)}
                  className={quietButton}
                  title="Look for files added from other devices or the command-line tool"
                >
                  Refresh
                </button>
              </div>
            </div>
          </div>

          {notConfigured && (
            <div className="blueprint-panel p-8 max-w-lg">
              <h2 className="lettering text-2xl font-semibold text-blueprint-cyan mb-2">Connect a Discord server first</h2>
              <p className="text-blueprint-muted text-sm mb-5">
                DiscVault keeps your files in a Discord server you own. Connect one to start uploading, or open an invite link a friend sent you.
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
              <button onClick={() => void fetchFiles(true)} className={`${quietButton} mt-4`}>
                Try again
              </button>
            </div>
          )}

          {!loading && !error && !notConfigured && serverFiles.length === 0 && (
            <div className="blueprint-panel p-10 max-w-xl mx-auto text-center">
              <h2 className="lettering text-2xl font-semibold text-blueprint-cyan mb-2">Nothing here yet</h2>
              <p className="text-blueprint-muted text-sm mb-6">
                {current?.canUploadFromWeb === false
                  ? "Nobody has added a file to this server yet. When they do, it shows up here."
                  : "Upload a file and it is split into pieces and kept in your Discord server. Files of any size work."}
              </p>
              <div className="flex gap-3 justify-center">
                {current?.canUploadFromWeb !== false && (
                  <button
                    onClick={() => setShowUpload(true)}
                    className="lettering px-5 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors"
                  >
                    Upload your first file
                  </button>
                )}
                <button onClick={() => void fetchFiles(true)} className={`${quietButton} px-4 py-2`}>
                  Refresh
                </button>
              </div>
            </div>
          )}

          {!loading && !error && !searching && <FolderGrid folders={view.folders} onOpen={openFolder} />}

          {!loading && shown.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {shown.map((f) => (
                <FileCard
                  key={f.fileId}
                  manifest={f}
                  showFolder={searching}
                  onEdit={(file) => { setEditing(file); setEditError(null); }}
                  onDeleted={(id) => setFiles((prev) => prev.filter((x) => x.fileId !== id))}
                />
              ))}
            </div>
          )}

          {!loading && searching && shown.length === 0 && serverFiles.length > 0 && (
            <p className="text-center py-12 text-blueprint-muted text-sm">
              No files match &quot;{search}&quot;
            </p>
          )}

          {!loading && !searching && path !== "" && view.files.length === 0 && view.folders.length === 0 && (
            <p className="text-center py-12 text-blueprint-muted text-sm">This folder is empty.</p>
          )}
        </main>
      </div>

      {editing && (
        <MoveRenameDialog
          title={editing.title}
          folder={editing._folder ?? ""}
          folders={allFolders(serverFiles)}
          saving={saving}
          error={editError}
          onSave={(t, f) => void saveEdit(t, f)}
          onClose={() => setEditing(null)}
        />
      )}

      {showUpload && (
        <UploadModal
          targets={uploadTargets(servers)}
          selected={current}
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
