"use client";
import type { Drive, DriveItem, FolderRef, InvitePreview } from "@discvault/drive";
import { Button, Dialog, formatCount, KeyHint, Switch, TextField } from "@discvault/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useActions } from "../app/actions";
import { useDrive } from "../app/context";
import { isSingleKey, type KeyMap, useKeys, WEB_KEYS } from "../app/keys";

export function NewFolderDialog({ at, where, onClose }: { at: FolderRef; where: string; onClose: () => void }) {
  const actions = useActions();
  const [name, setName] = useState("New folder");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const n = name.trim();
    if (!n) return setError("A folder needs a name");
    if (n.includes("/")) return setError('A folder name can\'t contain "/"');
    setBusy(true);
    const err = await actions.createFolder(at, n);
    setBusy(false);
    if (err) setError(err);
    else onClose();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="New folder"
      description={`In ${where}`}
      size="s"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            Create
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)}>
        <TextField
          label="Name"
          value={name}
          onChange={(e) => {
            setName(e.currentTarget.value);
            setError(null);
          }}
          onFocus={(e) => e.currentTarget.select()}
          error={error ?? undefined}
          autoComplete="off"
        />
      </form>
    </Dialog>
  );
}

export function RenameDialog({ item, onClose }: { item: DriveItem; onClose: () => void }) {
  const actions = useActions();
  const [name, setName] = useState(item.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const n = name.trim();
    if (!n) return setError("A name can't be empty");
    if (item.kind === "folder" && n.includes("/")) return setError('A folder name can\'t contain "/"');
    if (n === item.name) return onClose();
    setBusy(true);
    const err = await actions.rename(item, n);
    setBusy(false);
    if (err) setError(err);
    else onClose();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={item.kind === "folder" ? "Rename folder" : "Rename file"}
      description={item.kind === "folder" ? "Everything inside keeps its place." : "Only the name changes. The pieces on Discord stay as they are."}
      size="s"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" busy={busy} onClick={() => void submit()}>
            Rename
          </Button>
        </>
      }
    >
      <form onSubmit={(e) => void submit(e)}>
        <TextField
          label="Name"
          value={name}
          selectStem={item.kind === "file"}
          onChange={(e) => {
            setName(e.currentTarget.value);
            setError(null);
          }}
          error={error ?? undefined}
          autoComplete="off"
        />
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirm,
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  confirm: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open
      role="alertdialog"
      onClose={onClose}
      dismissible={!busy}
      title={title}
      size="s"
      footer={
        <>
          <Button onClick={onClose} data-autofocus disabled={busy}>
            Cancel
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            busy={busy}
            onClick={async () => {
              setBusy(true);
              await onConfirm();
              setBusy(false);
              onClose();
            }}
          >
            {confirm}
          </Button>
        </>
      }
    >
      <p className="dv-dialog-p">{body}</p>
    </Dialog>
  );
}

/** Every shortcut for a key map, in the order the list shows them. */
export function keyList(k: KeyMap): Array<readonly [string, string]> {
  return [
    [k.search, "Search files, folders, settings and actions"],
    ["/", "Search"],
    [k.upload, "Upload files"],
    [k.uploadFolder, "Upload a folder"],
    [k.newFolder, "New folder"],
    [k.editPath, "Type a location"],
    ["Enter", "Open a folder, or show a file's details"],
    ["Backspace", "Up one folder"],
    ["Alt+↑", "Up one folder"],
    ["F2", "Rename"],
    ["Del", "Move to Trash"],
    ["S", "Star or unstar"],
    [k.copyLink, "Copy link"],
    ["Ctrl+A", "Select everything"],
    ["Shift+↓", "Select the next one too"],
    ["Esc", "Clear the selection"],
    ["Shift+F10", "Open the menu"],
    [k.details, "Details"],
    ...(k.transfers ? [[k.transfers, "Transfers"] as const] : []),
    [k.help, "These keys"],
    ["?", "These keys"],
  ];
}

/** The website's shortcuts (the help page lists them). */
export const KEYS: ReadonlyArray<readonly [string, string]> = keyList(WEB_KEYS);

/**
 * Every shortcut that works here. Keys without Ctrl or Alt ("Shift+F", "/", "?") can be turned off,
 * for people whose speech input or a stray key would set them off; keys that only work while the
 * list has focus (S, F2) stay.
 */
/** The shortcuts that work here now: this app's keys, without the single keys when they're turned off. */
export function useShortcutList(): Array<readonly [string, string]> {
  const { singleKeys } = useDrive();
  const keys = useKeys();
  const global = new Set(["/", "?", keys.upload, keys.newFolder, keys.uploadFolder]);
  return keyList(keys).filter(([k]) => singleKeys || !(global.has(k) && isSingleKey(k)));
}

export function KeysDialog({ onClose }: { onClose: () => void }) {
  const { singleKeys, setSingleKeys } = useDrive();
  const list = useShortcutList();
  return (
    <Dialog open onClose={onClose} title="Keyboard shortcuts" size="l" className="dv-keysdlg" footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <Switch
        checked={singleKeys}
        onChange={setSingleKeys}
        label="Shortcuts without Ctrl or Alt"
        description="Shift+F, Shift+U, / and ? work anywhere on the page. Turn them off if they get in your way."
      />
      <dl className="dv-keys">
        {list.map(([k, what]) => (
          <div key={`${k}-${what}`}>
            <dt>
              <KeyHint keys={k} size="s" />
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}

/** "https://…/join/AbCd…" or the bare code. */
export function codeFrom(text: string): string | null {
  const t = text.trim();
  const m = t.match(/join\/([A-Za-z0-9_-]{12})/) ?? t.match(/^([A-Za-z0-9_-]{12})$/);
  return m?.[1] ?? null;
}

/** Join a drive by its invite link. With `code` (a link opened in the app), it's looked up at once. */
export function JoinDialog({ code: given, onClose }: { code?: string; onClose: () => void }) {
  const { backend, nav, refresh } = useDrive();
  const [text, setText] = useState(given ?? "");
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const code = codeFrom(text);
  const look = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!code) return setError("Paste the whole invite link, or its 12-character code");
    setBusy(true);
    try {
      setPreview(await backend.previewInvite(code));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  // A link's code: show where it leads straight away (joining still takes the Join button).
  const looked = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for the code it opened with
  useEffect(() => {
    if (!given || looked.current) return;
    looked.current = true;
    void look();
  }, []);
  const join = async () => {
    if (!code) return;
    setBusy(true);
    try {
      const d: Drive = await backend.acceptInvite(code);
      refresh();
      onClose();
      nav.go({ view: "drive", driveId: d.id, path: [] });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={preview ? `Join ${preview.driveName}?` : "Join a drive"}
      description={
        preview
          ? `${preview.ownerName}'s drive: ${formatCount(preview.fileCount)} files, ${formatCount(preview.memberCount)} people. You'll be able to download everything in it.`
          : "Paste the invite link a friend sent you."
      }
      size="s"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {preview ? (
            <Button variant="primary" icon="userPlus" busy={busy} onClick={() => void join()}>
              Join
            </Button>
          ) : (
            <Button variant="primary" busy={busy} onClick={() => void look()}>
              Continue
            </Button>
          )}
        </>
      }
    >
      {preview ? (
        error ? <p className="dv-field__error">{error}</p> : null
      ) : (
        <form onSubmit={(e) => void look(e)}>
          <TextField
            label="Invite link"
            placeholder="https://discvault.onrender.com/join/…"
            value={text}
            onChange={(e) => {
              setText(e.currentTarget.value);
              setError(null);
            }}
            error={error ?? undefined}
            autoComplete="off"
          />
        </form>
      )}
    </Dialog>
  );
}

/** When the clipboard says no: the link, selected, in a field to copy by hand (Ctrl+C). */
export function CopyDialog({ title, url, onClose }: { title: string; url: string; onClose: () => void }) {
  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      description="Your browser didn't let DiscVault copy it. The link is selected: press Ctrl+C (or ⌘C) to copy it."
      size="s"
      footer={
        <Button variant="primary" onClick={onClose}>
          Done
        </Button>
      }
    >
      <TextField label="Link" value={url} readOnly data-autofocus onFocus={(e) => e.currentTarget.select()} />
    </Dialog>
  );
}
