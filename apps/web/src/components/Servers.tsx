"use client";

// The library's server rail (like Discord's, in round initials), the folder
// breadcrumb and folder tiles, and the Move or rename window.

import { useState } from "react";
import { breadcrumb, initials, type RailServer } from "@/lib/catalogue";
import { formatBytes } from "@/lib/format";

export type { RailServer };

const quiet =
  "lettering px-3 py-1.5 text-sm border border-blueprint-border text-blueprint-cyanDim hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors";
const solid =
  "lettering px-4 py-1.5 text-sm font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors disabled:opacity-60";

/** One round button per server, the open one filled; owners get a small mark. "+" joins one. */
export function ServerRail({
  servers,
  selected,
  onSelect,
  onJoin,
}: {
  servers: RailServer[];
  selected: string | null;
  onSelect: (id: string) => void;
  onJoin: () => void;
}) {
  return (
    <nav aria-label="Servers" className="flex md:flex-col gap-3 md:w-[76px] shrink-0 md:border-r border-b md:border-b-0 border-blueprint-border px-3 py-3 md:py-6 items-center overflow-x-auto md:overflow-visible">
      {servers.map((s) => {
        const open = s.id === selected;
        return (
          <div key={s.id} className="relative flex items-center">
            {/* the bar beside the open server, as in Discord */}
            <span
              aria-hidden="true"
              className={`hidden md:block absolute -left-3 w-1 bg-blueprint-cyan transition-all ${open ? "h-9" : "h-0"}`}
            />
            <button
              type="button"
              onClick={() => onSelect(s.id)}
              aria-current={open ? "page" : undefined}
              title={`${s.name}${s.role === "owner" ? " (yours)" : ""}`}
              className={`lettering relative w-12 h-12 rounded-full border text-base font-semibold flex items-center justify-center transition-colors ${
                open
                  ? "bg-blueprint-cyan text-blueprint-bg border-blueprint-cyan"
                  : "border-blueprint-border text-blueprint-cyan hover:border-blueprint-cyan"
              }`}
            >
              {initials(s.name)}
              {s.role === "owner" && (
                <span
                  aria-label="Owner"
                  className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-blueprint-navy border border-blueprint-cyan text-blueprint-cyan text-[10px] flex items-center justify-center"
                >
                  ★
                </span>
              )}
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={onJoin}
        title="Join a server with an invite link"
        aria-label="Join a server"
        className="w-12 h-12 rounded-full border border-dashed border-blueprint-border text-blueprint-cyanDim text-2xl leading-none flex items-center justify-center hover:border-blueprint-cyan hover:text-blueprint-cyan transition-colors"
      >
        +
      </button>
    </nav>
  );
}

/** "Paste an invite link": shown when "+" on the rail is pressed. */
export function JoinServerPanel({ onSubmit, onClose, error }: { onSubmit: (value: string) => void; onClose: () => void; error: string | null }) {
  const [value, setValue] = useState("");
  return (
    <section className="blueprint-panel p-5 max-w-lg mb-6" aria-labelledby="join-heading">
      <h2 id="join-heading" className="lettering text-xl font-semibold text-blueprint-cyan mb-1">Join a server</h2>
      <p className="text-blueprint-muted text-sm mb-3">Paste the invite link a friend sent you, or just its code.</p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(value);
        }}
      >
        <label className="sr-only" htmlFor="join-link">Invite link or code</label>
        <input
          id="join-link"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="https://.../join/AbCd1234efgh"
          className="flex-1 bg-blueprint-bg border border-blueprint-border text-blueprint-cyanDim text-sm px-3 py-1.5 outline-none focus:border-blueprint-cyan placeholder:text-blueprint-muted font-mono"
        />
        <button type="submit" className={solid} disabled={!value.trim()}>Open</button>
        <button type="button" className={quiet} onClick={onClose}>Cancel</button>
      </form>
      {error && <p className="text-red-400 text-xs mt-2" role="alert">{error}</p>}
    </section>
  );
}

/** All files / Movies / 2024, each a link back up. */
export function Breadcrumb({ path, onOpen }: { path: string; onOpen: (path: string) => void }) {
  const crumbs = breadcrumb(path);
  return (
    <nav aria-label="Folder" className="flex flex-wrap items-center gap-1 text-sm">
      {crumbs.map((c, i) => {
        const last = i === crumbs.length - 1;
        return (
          <span key={c.path || "top"} className="flex items-center gap-1">
            {i > 0 && <span className="text-blueprint-muted" aria-hidden="true">/</span>}
            {last ? (
              <span className="lettering text-blueprint-cyan font-semibold" aria-current="page">{c.name}</span>
            ) : (
              <button type="button" onClick={() => onOpen(c.path)} className="lettering text-blueprint-cyanDim hover:text-blueprint-cyan underline-offset-4 hover:underline">
                {c.name}
              </button>
            )}
          </span>
        );
      })}
    </nav>
  );
}

/** The folders inside the open one, drawn as folder tabs. */
export function FolderGrid({ folders, onOpen }: { folders: Array<{ name: string; path: string; count: number }>; onOpen: (path: string) => void }) {
  if (folders.length === 0) return null;
  return (
    <ul className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 mb-8" aria-label="Folders">
      {folders.map((f) => (
        <li key={f.path}>
          <button
            type="button"
            onClick={() => onOpen(f.path)}
            className="blueprint-panel w-full text-left px-4 py-3 flex items-center gap-3 hover:border-blueprint-cyan transition-colors"
          >
            <svg width="28" height="22" viewBox="0 0 28 22" fill="none" stroke="currentColor" strokeWidth="1.25" className="text-blueprint-cyan shrink-0" aria-hidden="true">
              <path d="M1 3.5h9l2.5 3H27v14H1z" />
              <path d="M1 8.5h26" strokeOpacity="0.5" />
            </svg>
            <span className="min-w-0">
              <span className="lettering block text-blueprint-cyan font-semibold truncate">{f.name}</span>
              <span className="block text-[11px] text-blueprint-muted">{f.count} file{f.count === 1 ? "" : "s"}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The open server's title strip: name, counts and its settings. */
export function ServerHeader({ server, settingsHref }: { server: RailServer; settingsHref: string | null }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="lettering text-4xl font-semibold leading-none text-blueprint-cyan truncate">{server.name}</h1>
        <p className="text-blueprint-muted text-sm mt-2">
          {server.fileCount} file{server.fileCount === 1 ? "" : "s"}
          {server.totalBytes !== undefined && <> · {formatBytes(server.totalBytes)}</>}
          {server.memberCount !== undefined && <> · {server.memberCount} member{server.memberCount === 1 ? "" : "s"}</>}
          {server.role === "owner" ? " · you own it" : ""}
          {server.canUploadFromWeb === false ? " · you can download from it" : ""}
        </p>
      </div>
      {settingsHref && (
        <a href={settingsHref} className={quiet}>
          {server.role === "owner" ? "Server settings" : "Members"}
        </a>
      )}
    </div>
  );
}

/** Move a file to another folder, or change its title. The folder field takes a new path too. */
export function MoveRenameDialog({
  title,
  folder,
  folders,
  saving,
  error,
  onSave,
  onClose,
}: {
  title: string;
  folder: string;
  folders: string[];
  saving: boolean;
  error: string | null;
  onSave: (title: string, folder: string) => void;
  onClose: () => void;
}) {
  const [newTitle, setNewTitle] = useState(title);
  const [newFolder, setNewFolder] = useState(folder);
  const choices = ["", ...folders.filter((f) => f !== "")];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-blueprint-bg/80 px-4" role="dialog" aria-modal="true" aria-labelledby="move-heading">
      <form
        className="blueprint-panel bg-blueprint-navy p-6 w-full max-w-lg flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave(newTitle, newFolder);
        }}
      >
        <h2 id="move-heading" className="lettering text-2xl font-semibold text-blueprint-cyan leading-none">Move or rename</h2>
        <div className="flex flex-col gap-1">
          <label htmlFor="move-title" className="lettering text-[11px] uppercase text-blueprint-muted">Title</label>
          <input
            id="move-title"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            maxLength={300}
            className="bg-blueprint-bg border border-blueprint-border text-blueprint-cyan text-sm px-3 py-2 outline-none focus:border-blueprint-cyan"
          />
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="lettering text-[11px] uppercase text-blueprint-muted mb-1">Folder</legend>
          <ul className="max-h-44 overflow-y-auto border border-blueprint-border divide-y divide-blueprint-border/40">
            {choices.map((f) => (
              <li key={f || "top"}>
                <label className="flex items-center gap-2 px-3 py-1.5 text-sm cursor-pointer hover:bg-blueprint-panel">
                  <input type="radio" name="move-folder" value={f} checked={newFolder === f} onChange={() => setNewFolder(f)} />
                  <span className={f ? "text-blueprint-cyanDim" : "text-blueprint-cyan"}>{f ? f.split("/").join(" / ") : "Top level"}</span>
                </label>
              </li>
            ))}
          </ul>
          <label htmlFor="move-folder-path" className="text-xs text-blueprint-muted">Or type a folder, new ones too (Movies/2024)</label>
          <input
            id="move-folder-path"
            value={newFolder}
            onChange={(e) => setNewFolder(e.target.value)}
            placeholder="Top level"
            className="bg-blueprint-bg border border-blueprint-border text-blueprint-cyanDim text-sm px-3 py-2 outline-none focus:border-blueprint-cyan placeholder:text-blueprint-muted font-mono"
          />
        </fieldset>
        {error && <p className="text-red-400 text-xs" role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={quiet} onClick={onClose}>Cancel</button>
          <button type="submit" className={solid} disabled={saving || !newTitle.trim()}>{saving ? "Saving" : "Save"}</button>
        </div>
      </form>
    </div>
  );
}
