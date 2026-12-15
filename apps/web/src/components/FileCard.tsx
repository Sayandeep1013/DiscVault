"use client";

import { useState } from "react";
import type { FileEntry } from "@/lib/db";
import { formatBytes, formatDate } from "@/lib/format";
import { DimensionLine } from "@/components/Blueprint";

interface FileCardProps {
  manifest: FileEntry;
  onDeleted: (fileId: string) => void;
  /** Opens Move or rename; shown when the user may change the file */
  onEdit?: (file: FileEntry) => void;
  /** Shown while searching, so a match deep in a folder says where it is */
  showFolder?: boolean;
}

export default function FileCard({ manifest, onDeleted, onEdit, showFolder = false }: FileCardProps) {
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const remove = async () => {
    if (!window.confirm(`Delete "${manifest.title}"? It is removed from Discord too. This cannot be undone.`)) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(manifest.fileId)}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      onDeleted(manifest.fileId);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
      setDeleting(false);
    }
  };

  const copyId = async () => {
    await navigator.clipboard.writeText(manifest.fileId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  // Use a plain anchor click — the browser handles the download natively,
  // streams directly to disk, shows its own progress in the download tray.
  // This avoids loading the entire file into JS memory (which crashes for large files).
  const download = async () => {
    setDownloading(true);
    setDownloadError(null);
    // Ask first: when Discord can't hand over the pieces, say why here instead
    // of leaving a failed download in the browser's tray.
    try {
      const res = await fetch(`/api/download/${encodeURIComponent(manifest.fileId)}?check=1`);
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
      setDownloading(false);
      return;
    }
    const a = document.createElement("a");
    a.href = `/api/download/${manifest.fileId}`;
    // filename* in Content-Disposition handles the real name; this is a fallback
    a.download = manifest.originalFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Reset button after short delay — browser has taken over the download
    setTimeout(() => setDownloading(false), 2000);
  };

  return (
    <article className="blueprint-panel p-5 pb-4 flex flex-col gap-4 hover:border-blueprint-cyan transition-colors">
      <header className="min-w-0">
        <div className="text-[11px] text-blueprint-muted mb-1">{fileKind(manifest.mimeType)}</div>
        <h2 className="lettering text-xl font-semibold leading-tight text-blueprint-cyan truncate" title={manifest.title}>
          {manifest.title}
        </h2>
        {showFolder && (
          <div className="text-[11px] text-blueprint-muted truncate mt-0.5" title={manifest._folder || "Top level"}>
            In {manifest._folder ? manifest._folder.split("/").join(" / ") : "the top level"}
          </div>
        )}
        {manifest.originalFilename !== manifest.title && (
          <div className="text-xs text-blueprint-muted truncate mt-0.5" title={manifest.originalFilename}>
            {manifest.originalFilename}
          </div>
        )}
      </header>

      <DimensionLine label={formatBytes(manifest.size)} parts={manifest.totalChunks} />

      {/* Title block */}
      <dl className="grid grid-cols-[1.4fr_1fr] border border-blueprint-border text-xs mt-auto">
        <div className="col-span-2 px-2 py-1.5 border-b border-blueprint-border flex items-baseline gap-2 min-w-0">
          <dt className="lettering text-[10px] uppercase text-blueprint-muted shrink-0">File ID</dt>
          <dd className="font-mono text-[12px] text-blueprint-cyan truncate">{manifest.fileId}</dd>
        </div>
        {manifest._uploader !== undefined ? (
          <div className="px-2 py-1.5 border-r border-blueprint-border min-w-0">
            <dt className="lettering text-[10px] uppercase text-blueprint-muted">Uploaded by</dt>
            <dd className="truncate text-blueprint-cyanDim" title={manifest._uploader?.name}>{manifest._uploader?.name ?? "Unknown"}</dd>
          </div>
        ) : (
          <div className="px-2 py-1.5 border-r border-blueprint-border min-w-0">
            <dt className="lettering text-[10px] uppercase text-blueprint-muted">Server</dt>
            <dd className="truncate text-blueprint-cyanDim" title={manifest._serverName}>{manifest._serverName || "Unknown"}</dd>
          </div>
        )}
        <div className="px-2 py-1.5 min-w-0">
          <dt className="lettering text-[10px] uppercase text-blueprint-muted">Added</dt>
          <dd className="truncate text-blueprint-cyanDim">{formatDate(manifest.createdAt)}</dd>
        </div>
      </dl>

      <div className="flex flex-wrap gap-2">
        <button
          onClick={download}
          disabled={downloading}
          className="lettering flex-1 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors disabled:opacity-60 disabled:cursor-wait"
        >
          {downloading ? "Starting download" : "Download"}
        </button>
        <button
          onClick={() => void copyId()}
          className="lettering px-3 py-2 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
          title="Copy the file ID, for the command-line tool"
        >
          {copied ? "Copied" : "Copy ID"}
        </button>
        {manifest._canEdit && onEdit && (
          <button
            onClick={() => onEdit(manifest)}
            className="lettering px-3 py-2 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
            title="Move it to another folder or change its title"
          >
            Move
          </button>
        )}
        {manifest._canDelete && (
          <button
            onClick={() => void remove()}
            disabled={deleting}
            className="lettering px-3 py-2 text-sm border border-blueprint-border text-red-400 hover:border-red-400 transition-colors disabled:opacity-60"
          >
            {deleting ? "Deleting" : "Delete"}
          </button>
        )}
      </div>
      {downloadError && <p className="text-xs text-red-400">Could not download: {downloadError}</p>}
      {deleteError && <p className="text-xs text-red-400">Could not delete: {deleteError}</p>}
    </article>
  );
}

function fileKind(mimeType: string | null | undefined): string {
  if (!mimeType) return "File";
  if (mimeType.startsWith("video/")) return "Video";
  if (mimeType.startsWith("audio/")) return "Audio";
  if (mimeType.startsWith("image/")) return "Image";
  if (mimeType.includes("pdf")) return "PDF";
  if (/zip|tar|rar|7z|compressed/.test(mimeType)) return "Archive";
  if (mimeType.startsWith("text/")) return "Text";
  return "File";
}
