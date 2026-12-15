"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes } from "@/lib/format";
import { PIECE_SIZE, WEBHOOK_UPLOAD_LIMIT, shouldRetryStatus, uploadSizeError } from "@/lib/upload-limits";
import { NO_UPLOAD_HERE_MESSAGE, defaultUploadTarget, uploadBlocked, type RailServer, type UploadTargetServer } from "@/lib/catalogue";

const CHUNK_SIZE = PIECE_SIZE; // 9 MB
const PARALLEL_CHUNKS = 3;

interface UploadedChunkInfo {
  index: number;
  messageId: string;
  channelId: string;
  guildId: string;
  chunkSha256: string;
  attachmentId?: string;
}

interface FileUploadJob {
  id: string;
  file: File;
  status: "queued" | "uploading" | "done" | "error";
  chunk: number;
  total: number;
  bytes: number;
  fileId?: string;
  error?: string;
  startedAt?: number;
}

interface UploadModalProps {
  onClose: () => void;
  /** All uploads ended; `allOk` is false when any file failed or was refused. */
  onDone: (allOk: boolean) => void;
  /** The servers the website can upload into. Empty: no server is named, as before (the server picks). */
  targets?: UploadTargetServer[];
  /** The server open on the rail: the default target */
  selected?: RailServer | null;
}

let jobCounter = 0;

function hexFromBuffer(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export default function UploadModal({ onClose, onDone, targets = [], selected = null }: UploadModalProps) {
  const [phase, setPhase] = useState<"pick" | "uploading" | "allDone">("pick");
  // Where the files go: picked once, kept for the whole batch
  const [targetId, setTargetId] = useState<string | null>(() => defaultUploadTarget(targets, selected?.id ?? null)?.id ?? null);
  const target = targets.find((t) => t.id === targetId) ?? null;
  const blocked = uploadBlocked(selected);
  const mustPick = targets.length > 0 && !target;
  const guildRef = useRef<string | null>(null);
  const [jobs, setJobs] = useState<FileUploadJob[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // Uploads into a vault channel (no bot) go through our server: 100 MB per file.
  // Unknown until /api/auth/me answers; the server refuses too-big files as well.
  const limitRef = useRef<number | null>(null);
  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { uploadLimitBytes?: number | null } | null) => {
        limitRef.current = typeof d?.uploadLimitBytes === "number" ? d.uploadLimitBytes : null;
      })
      .catch(() => {});
  }, []);

  const updateJob = (id: string, patch: Partial<FileUploadJob>) =>
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, ...patch } : j)));

  const uploadOne = useCallback(async (job: FileUploadJob): Promise<boolean> => {
    updateJob(job.id, { status: "uploading", startedAt: Date.now() });

    const file = job.file;
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);

    // Generate a unique file ID on the client
    const fileId =
      "vv_" +
      Array.from(crypto.getRandomValues(new Uint8Array(7)))
        .map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62])
        .join("");

    updateJob(job.id, { total: totalChunks });

    const uploadedChunks: UploadedChunkInfo[] = [];
    let bytesDone = 0;

    const uploadChunkAt = async (i: number) => {
      const start = i * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, file.size);
      // File.slice does NOT load the whole file — reads only this 9MB window
      const chunkBuf = await file.slice(start, end).arrayBuffer();

      // Per-chunk SHA-256 using built-in WebCrypto
      const chunkSha256 = hexFromBuffer(await crypto.subtle.digest("SHA-256", chunkBuf));

      // Each chunk is a small, independent POST; retried on network errors, 5xx
      // and 429 only. Any other 4xx (too big, wrong piece, vault gone) is final.
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (abortRef.current?.signal.aborted) throw new Error("Cancelled");
        let noRetry = false;
        try {
          const res = await fetch("/api/upload/chunk", {
            method: "POST",
            headers: {
              "Content-Type": "application/octet-stream",
              ...(guildRef.current ? { "x-guild-id": guildRef.current } : {}),
              "x-file-id": fileId,
              "x-chunk-index": String(i),
              "x-file-size": String(file.size),
              "x-filename": encodeURIComponent(file.name),
            },
            body: chunkBuf,
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({})) as { error?: string };
            noRetry = !shouldRetryStatus(res.status);
            throw new Error(err.error ?? `Chunk ${i} upload failed (HTTP ${res.status})`);
          }
          const data = await res.json() as { messageId: string; channelId: string; guildId: string; attachmentId?: string };
          uploadedChunks.push({ index: i, ...data, chunkSha256 });
          bytesDone += end - start;
          updateJob(job.id, { chunk: uploadedChunks.length, total: totalChunks, bytes: bytesDone });
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (noRetry) throw lastErr;
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        }
      }
      throw lastErr ?? new Error(`Chunk ${i} upload failed`);
    };

    try {
      // A few chunks in flight at once; the server queues around Discord's rate limits
      let next = 0;
      const worker = async () => {
        while (next < totalChunks) {
          const i = next++;
          await uploadChunkAt(i);
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, totalChunks) }, worker));
      uploadedChunks.sort((a, b) => a.index - b.index);

      // Finalize — save manifest in DB and post to Discord
      const finalRes = await fetch("/api/upload/finalize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(guildRef.current ? { guildId: guildRef.current } : {}),
          fileId,
          filename: file.name,
          title: file.name,
          size: file.size,
          chunks: uploadedChunks,
        }),
      });

      if (!finalRes.ok) {
        const err = await finalRes.json() as { error?: string };
        throw new Error(err.error ?? "Failed to save manifest");
      }

      updateJob(job.id, { status: "done", fileId, bytes: file.size });
      return true;
    } catch (err) {
      updateJob(job.id, {
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }, []);

  const startAll = useCallback(
    async (newJobs: FileUploadJob[], refused: number) => {
      setPhase("uploading");
      abortRef.current = new AbortController();
      let ok = refused === 0;
      for (const job of newJobs) {
        if (!(await uploadOne(job))) ok = false;
      }
      setPhase("allDone");
      onDone(ok);
    },
    [uploadOne, onDone]
  );

  const addFiles = (files: FileList | File[]) => {
    if (blocked || mustPick) return;
    if (phase === "pick") guildRef.current = target?.guildId ?? null;
    // Into a webhook vault: 100 MB per file; through a bot: no cap
    const limit = target ? (target.viaWebhook ? WEBHOOK_UPLOAD_LIMIT : null) : limitRef.current;
    const arr = Array.from(files);
    const newJobs: FileUploadJob[] = arr.map((f): FileUploadJob => {
      const tooBig = uploadSizeError(f.size, limit);
      return {
        id: String(++jobCounter),
        file: f,
        status: tooBig ? "error" : "queued",
        chunk: 0,
        total: 0,
        bytes: 0,
        ...(tooBig ? { error: tooBig } : {}),
      };
    });
    setJobs((prev) => [...prev, ...newJobs]);
    const queued = newJobs.filter((j) => j.status === "queued");
    // Files refused for size stay listed with their message; nothing is sent for them
    if (phase === "pick" && queued.length > 0) void startAll(queued, newJobs.length - queued.length);
  };

  const totalFiles = jobs.length;
  const doneCount = jobs.filter((j) => j.status === "done").length;
  const errorCount = jobs.filter((j) => j.status === "error").length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#0b2556]/70 backdrop-blur-[3px]">
      <div className="blueprint-panel w-full max-w-xl mx-4 max-h-[85vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-blueprint-border shrink-0">
          <h2 className="lettering text-xl font-semibold text-blueprint-cyan">
            {phase === "pick"
              ? "Upload files"
              : phase === "uploading"
              ? `Uploading ${doneCount} of ${totalFiles}`
              : `${doneCount} of ${totalFiles} uploaded`}
          </h2>
          <button onClick={onClose} className="lettering text-sm text-blueprint-muted hover:text-blueprint-cyan">
            Close
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4 overflow-y-auto flex-1">
          {/* Where the files go */}
          {blocked ? (
            <p className="text-sm text-blueprint-muted" data-testid="upload-blocked">{NO_UPLOAD_HERE_MESSAGE}</p>
          ) : targets.length > 1 ? (
            <label className="text-sm text-blueprint-cyanDim flex items-center gap-2">
              Into
              <select
                value={targetId ?? ""}
                disabled={phase !== "pick"}
                onChange={(e) => setTargetId(e.target.value || null)}
                className="bg-blueprint-bg border border-blueprint-border px-2 py-1 text-blueprint-cyan"
              >
                {!target && <option value="">Pick a server</option>}
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </label>
          ) : target ? (
            <p className="text-sm text-blueprint-cyanDim" data-testid="upload-target">{`Into ${target.name}`}</p>
          ) : null}

          {/* Drop zone */}
          {phase !== "allDone" && !blocked && !mustPick && (
            <div
              className={`border-2 border-dashed p-6 text-center cursor-pointer transition-colors ${
                dragOver ? "border-blueprint-cyan bg-blueprint-cyan/5" : "border-blueprint-border hover:border-blueprint-cyanDim"
              }`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); }}
              onClick={() => {
                const input = document.createElement("input");
                input.type = "file";
                input.multiple = true;
                input.onchange = () => { if (input.files?.length) addFiles(input.files); };
                input.click();
              }}
            >
              <div className="text-blueprint-cyanDim text-sm">
                {jobs.length === 0 ? "Drop files here, or click to choose them" : "Add more files"}
              </div>
            </div>
          )}

          {/* Job list */}
          {jobs.length > 0 && (
            <div className="flex flex-col gap-3">
              {jobs.map((job) => {
                const pct = job.file.size > 0 ? Math.round((job.bytes / job.file.size) * 100) : 0;
                return (
                  <div key={job.id} className="border border-blueprint-border p-3 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-blueprint-cyanDim text-xs truncate flex-1" title={job.file.name}>
                        {job.file.name}
                      </span>
                      <span className="text-blueprint-muted text-xs shrink-0">{formatBytes(job.file.size)}</span>
                      <StatusBadge status={job.status} />
                    </div>

                    {job.status === "uploading" && (
                      <>
                        <div className="w-full h-1.5 bg-blueprint-bg border border-blueprint-border">
                          <div
                            className="h-full bg-blueprint-cyan transition-all duration-300"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <div className="text-xs text-blueprint-muted flex justify-between">
                          <span>{pct}%</span>
                          {job.total > 0 && <span>Piece {job.chunk} of {job.total}</span>}
                          <span>{formatBytes(job.bytes)} / {formatBytes(job.file.size)}</span>
                        </div>
                      </>
                    )}

                    {job.status === "done" && job.fileId && (
                      <div className="font-mono text-xs text-blueprint-cyan bg-blueprint-bg border border-blueprint-cyanFaint px-2 py-1">
                        [{job.fileId}]
                      </div>
                    )}

                    {job.status === "error" && (
                      <div className="text-xs text-red-400">{job.error}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {phase === "allDone" && (
            <div className="text-center py-2">
              <div className="text-blueprint-cyanDim text-sm">
                {doneCount} file{doneCount !== 1 ? "s" : ""} uploaded
                {errorCount > 0 && <span className="text-red-400 ml-2">({errorCount} failed)</span>}
              </div>
              <button
                onClick={onClose}
                className="lettering mt-4 px-6 py-2 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors"
              >
                Back to your vault
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: FileUploadJob["status"] }) {
  const map = {
    queued: { label: "Queued", cls: "text-blueprint-muted border-blueprint-border" },
    uploading: { label: "Uploading", cls: "text-blueprint-cyan border-blueprint-cyan animate-pulse" },
    done: { label: "Uploaded", cls: "text-green-400 border-green-400" },
    error: { label: "Failed", cls: "text-red-400 border-red-400" },
  };
  const { label, cls } = map[status];
  return <span className={`text-xs border px-1.5 py-0.5 shrink-0 ${cls}`}>{label}</span>;
}
