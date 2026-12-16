"use client";
import type { BotServer, Drive, SignedInAccount, UpdateStatus } from "@discvault/drive";
import {
  Avatar,
  Badge,
  Button,
  cx,
  EmptyState,
  formatCount,
  formatDate,
  formatSize,
  Icon,
  KeyHint,
  ProgressBar,
  SearchField,
  SegmentedControl,
  Skeleton,
  Stepper,
  Switch,
  TextField,
  type Theme,
  useToast,
} from "@discvault/ui";
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useActions } from "../app/actions";
import { type Density, useAccounts, useDrive } from "../app/context";
import { useShortcutList } from "../dialogs/Simple";
import { LoadFailed } from "../parts/LoadFailed";
import { useAppSettings, useChannels, useSettingsEnv, useUpdates } from "./data";
import { describe, type SectionId, type SettingDef, settingMatches, visibleSections, visibleSettings } from "./registry";

/** The desktop app follows Windows; the website, whatever device it's on. */
const themes = (desktop: boolean): Array<{ value: Theme; label: string }> => [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: desktop ? "Same as Windows" : "Same as your device" },
];
const DENSITIES: Array<{ value: Density; label: string }> = [
  { value: "comfortable", label: "Comfortable" },
  { value: "compact", label: "Compact" },
];

const INTROS: Partial<Record<SectionId, string>> = {
  accounts: "Each account has its own drives. Switch any time from the top of the sidebar.",
  drives: "Every drive keeps its files as pieces in a Discord channel. DiscVault's own server keeps only the list of files.",
};

/** How long a setting stays highlighted after Ctrl+K opens it. */
const FLASH_MS = 1800;

/**
 * Settings (T5): sections down the left, the chosen section's settings on the right, a search over
 * all of them. Built from the registry, so a setting the backend can't do isn't there at all.
 */
export function SettingsView() {
  const { nav, settingFocus, clearSettingFocus, settingsNotice: notice, dismissSettingsNotice } = useDrive();
  const env = useSettingsEnv();
  const [q, setQ] = useState("");
  const [flash, setFlash] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const settings = useMemo(() => visibleSettings(env), [env]);
  const sections = useMemo(() => visibleSections(env), [env]);
  const asked = nav.route.view === "settings" ? nav.route.section : undefined;
  const current = sections.find((s) => s.id === asked)?.id ?? sections[0]?.id ?? "appearance";

  // Ctrl+K picked a setting: show its section, scroll to it, highlight it, put the focus on it.
  useEffect(() => {
    if (!settingFocus) return;
    const def = settings.find((s) => s.id === settingFocus);
    clearSettingFocus();
    if (!def) return;
    setQ("");
    setFlash(def.id);
    const t = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(t);
  }, [settingFocus, settings, clearSettingFocus]);

  // Once the highlighted row is on screen.
  useEffect(() => {
    if (!flash) return;
    const row = body.current?.querySelector<HTMLElement>(`[data-setting="${flash}"]`);
    if (!row) return;
    row.scrollIntoView?.({ block: "center", behavior: "smooth" });
    const control = row.querySelector<HTMLElement>(".dv-set__ctl button:not([disabled]), .dv-set__ctl input, .dv-set__ctl [tabindex='0']");
    (control ?? row).focus({ preventScroll: true });
  }, [flash]);

  const query = q.trim();
  const shown = query ? sections : sections.filter((s) => s.id === current);
  const groups = shown
    .map((sec) => ({ sec, rows: settings.filter((s) => s.section === sec.id && (!query || settingMatches(s, query))) }))
    .filter((g) => g.rows.length);

  return (
    <div className="dv-set">
      <aside className="dv-set__nav">
        <h1 className="dv-title dv-set__h1">Settings</h1>
        <SearchField className="dv-set__search" value={q} onChange={setQ} placeholder="Search settings" label="Search settings" />
        <nav className="dv-app__nav" aria-label="Settings sections">
          {sections.map((s) => {
            const here = !query && s.id === current;
            return (
              <button
                key={s.id}
                type="button"
                className={cx("dv-nav-item", here && "is-current")}
                aria-current={here ? "page" : undefined}
                onClick={() => {
                  setQ("");
                  nav.go({ view: "settings", section: s.id }, { replace: true });
                  body.current?.scrollTo?.({ top: 0 });
                }}
              >
                <Icon name={s.icon} size={18} />
                <span>{s.title}</span>
              </button>
            );
          })}
        </nav>
      </aside>
      <div className="dv-set__body" ref={body}>
        {notice ? (
          <p className="dv-set__alert" role="alert">
            <Icon name="warn" size={16} />
            <span>{notice}</span>
            <Button size="s" variant="quiet" icon="x" aria-label="Dismiss" onClick={dismissSettingsNotice} />
          </p>
        ) : null}
        {groups.map(({ sec, rows }) => (
          <section key={sec.id} className="dv-set__sec" aria-labelledby={`set-h-${sec.id}`}>
            <h2 id={`set-h-${sec.id}`} className="dv-title dv-set__h2">
              {sec.title}
            </h2>
            {INTROS[sec.id] && !query ? <p className="dv-dim dv-set__intro">{INTROS[sec.id]}</p> : null}
            {rows.map((def) => (
              <SettingRow key={def.id} def={def} flash={flash === def.id} />
            ))}
          </section>
        ))}
        {!groups.length ? (
          <EmptyState art="search" size="s" title={`No setting matches “${query}”`}>
            Try a shorter word, such as “dark”, “folder” or “channel”. Ctrl+K searches your files too.
          </EmptyState>
        ) : null}
      </div>
    </div>
  );
}

function SettingRow({ def, flash }: { def: SettingDef; flash: boolean }) {
  const id = useId();
  const labelId = `${id}-l`;
  const descId = `${id}-d`;
  const description = describe(def, useDrive().backend.capabilities.localPaths);
  return (
    <div className={cx("dv-set__row", def.layout === "block" && "is-wide", flash && "is-flash")} data-setting={def.id} tabIndex={-1}>
      <div className="dv-set__text">
        <b id={labelId}>{def.label}</b>
        {description ? (
          <span id={descId} className="dv-dim">
            {description}
          </span>
        ) : null}
      </div>
      <div className="dv-set__ctl">
        <SettingControl def={def} labelId={labelId} descId={description ? descId : undefined} />
      </div>
    </div>
  );
}

interface ControlProps {
  def: SettingDef;
  labelId: string;
  descId?: string;
}

function SettingControl({ def, labelId, descId }: ControlProps) {
  const ctx = useDrive();
  const app = useAppSettings();
  const toast = useToast();
  const label = def.label;
  const aria = { "aria-labelledby": labelId, "aria-describedby": descId };
  const save = async (patch: Parameters<typeof app.change>[0]) => {
    const err = await app.change(patch);
    if (err) toast.show({ tone: "warn", icon: "warn", message: `Couldn't change “${label}”. ${err}` });
  };
  const s = app.data;

  switch (def.id) {
    case "accounts.list":
      return <AccountsList />;
    case "accounts.add":
      return <AddAccountButton />;
    case "accounts.signout":
      return <SignOutButton />;
    case "drives.vault":
      return <VaultChannel />;
    case "drives.list":
      return <DrivesList />;
    case "drives.bots":
      return <BotServers />;
    case "drives.codes":
      return (
        <Button size="s" icon="key" onClick={() => ctx.links.codes && window.location.assign(ctx.links.codes)}>
          Open a code
        </Button>
      );
    case "appearance.theme":
      return <SegmentedControl label={label} value={ctx.theme} onChange={ctx.setTheme} options={themes(ctx.backend.capabilities.localPaths)} size="s" />;
    case "appearance.density":
      return <SegmentedControl label={label} value={ctx.density} onChange={ctx.setDensity} options={DENSITIES} size="s" />;
    case "appearance.motion":
      return <Switch checked={ctx.reduceMotion} onChange={ctx.setReduceMotion} {...aria} />;
    case "appearance.view":
      return (
        <SegmentedControl
          label={label}
          value={ctx.view}
          onChange={ctx.setView}
          options={[
            { value: "list", label: "List" },
            { value: "grid", label: "Grid" },
          ]}
          size="s"
        />
      );
    case "transfers.parallel":
      return (
        <Stepper
          label={label}
          value={s?.parallelTransfers ?? 2}
          min={1}
          max={6}
          valueText={(v) => `${v} at once`}
          onChange={(v) => void save({ parallelTransfers: v })}
        />
      );
    case "transfers.folder":
      return <DownloadFolder />;
    case "transfers.ask":
      return <Switch checked={!!s?.askWhereToSave} onChange={(v) => void save({ askWhereToSave: v })} {...aria} />;
    case "startup.windows":
      return <Switch checked={!!s?.startWithWindows} onChange={(v) => void save({ startWithWindows: v })} {...aria} />;
    case "startup.minimized":
      return <Switch checked={!!s?.startMinimized} onChange={(v) => void save({ startMinimized: v })} {...aria} />;
    case "startup.tray":
      return <Switch checked={!!s?.closeToTray} onChange={(v) => void save({ closeToTray: v })} {...aria} />;
    case "updates.version":
      return <UpdatesBlock />;
    case "updates.channel":
      return (
        <SegmentedControl
          label={label}
          value={s?.updateChannel ?? "stable"}
          onChange={(v) => void save({ updateChannel: v })}
          options={[
            { value: "stable", label: "Stable" },
            { value: "beta", label: "Beta" },
          ]}
          size="s"
        />
      );
    case "updates.auto":
      return <Switch checked={!!s?.autoUpdate} onChange={(v) => void save({ autoUpdate: v })} {...aria} />;
    case "keys.single":
      return <Switch checked={ctx.singleKeys} onChange={ctx.setSingleKeys} {...aria} />;
    case "keys.list":
      return <ShortcutList />;
    case "about.app":
      return <About />;
    default:
      return null;
  }
}

/** The same list as the ? dialog: this app's keys, and only the single keys that are on. */
function ShortcutList() {
  const list = useShortcutList();
  return (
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
  );
}

/* ---------------------------------------------------------------- accounts */

function AccountsList() {
  const { me, backend } = useDrive();
  const { multi, accounts } = useAccounts();
  const actions = useActions();
  if (me === undefined) return <Skeleton width="40%" height={12} />;
  if (!me) return <p className="dv-dim">Nobody is signed in.</p>;
  const list: SignedInAccount[] = multi && accounts.length ? accounts : [{ ...me, active: true }];
  return (
    <ul className="dv-set__list">
      {list.map((a) => (
        <li key={a.id} className="dv-set__item">
          <Avatar name={a.name} src={a.avatarUrl ?? undefined} size={32} decorative />
          <span className="dv-set__t">
            <b>{a.name}</b>
            <span className="dv-dim">{a.active ? (list.length > 1 ? "Using now" : "Signed in with Discord") : "Signed in"}</span>
          </span>
          {!a.active && multi ? (
            <Button size="s" onClick={() => void actions.switchTo(a.id)}>
              Switch
            </Button>
          ) : null}
          {list.length > 1 && backend.signOutAccount ? (
            <Button size="s" variant="quiet" icon="logout" onClick={() => actions.signOutAccount(a.id)}>
              Sign out
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function AddAccountButton() {
  const actions = useActions();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="s"
      icon="userPlus"
      busy={busy}
      onClick={async () => {
        setBusy(true);
        await actions.addAccount();
        setBusy(false);
      }}
    >
      Add another account
    </Button>
  );
}

function SignOutButton() {
  const actions = useActions();
  const { many } = useAccounts();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="s"
      icon="logout"
      busy={busy}
      onClick={async () => {
        setBusy(true);
        await actions.signOut();
        setBusy(false);
      }}
    >
      {many ? "Sign out of all accounts" : "Sign out"}
    </Button>
  );
}

/* ----------------------------------------------------- drives and channels */

function go(href: string | undefined) {
  if (href && typeof window !== "undefined") window.location.assign(href);
}

function VaultChannel() {
  const { links } = useDrive();
  const res = useChannels();
  if (res.loading) return <Skeleton width="60%" height={12} />;
  if (!res.data) return <LoadFailed what="Your channel" error={res.error} onRetry={res.reload} size="s" />;
  const vault = res.data.vault;
  if (!vault) {
    return (
      <div className="dv-set__stack">
        <p className="dv-set__p">DiscVault keeps your files in a channel of a Discord server you own. No bot needed.</p>
        {links.pickChannel ? (
          <div className="dv-set__btns">
            <Button size="s" variant="primary" icon="hash" onClick={() => go(links.pickChannel)}>
              Pick the channel
            </Button>
            <span className="dv-dim">Opens Discord&apos;s own screen.</span>
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="dv-set__stack">
      <p className="dv-set__p">Connected {formatDate(vault.connectedAt)}. Files you upload go into this channel, in 9 MB pieces.</p>
      <dl className="dv-set__ids">
        <dt>Server ID</dt>
        <dd>{vault.guildId}</dd>
        <dt>Channel ID</dt>
        <dd>{vault.channelId}</dd>
      </dl>
      {links.pickChannel ? (
        <div className="dv-set__btns">
          <Button size="s" icon="hash" onClick={() => go(links.pickChannel)}>
            Change channel
          </Button>
          <span className="dv-dim">Files already in the old channel stay downloadable.</span>
        </div>
      ) : null}
    </div>
  );
}

function DrivesList() {
  const { drives, drivesError, reloadDrives, nav } = useDrive();
  const [editing, setEditing] = useState<string | null>(null);
  if (!drives) {
    if (drivesError) return <LoadFailed what="Your drives" error={drivesError} onRetry={reloadDrives} size="s" />;
    return <Skeleton width="50%" height={12} />;
  }
  if (!drives.length) return <p className="dv-set__p">You&apos;re not in any drive yet. Pick a channel above, or open a friend&apos;s invite link.</p>;
  return (
    <div className="dv-set__stack">
      <ul className="dv-set__list">
        {drives.map((d) =>
          editing === d.id ? (
            <li key={d.id} className="dv-set__item">
              <RenameDrive drive={d} onDone={() => setEditing(null)} />
            </li>
          ) : (
            <li key={d.id} className="dv-set__item">
              <button type="button" className="dv-set__t dv-set__link" onClick={() => nav.go({ view: "drive", driveId: d.id, path: [] })}>
                <b>{d.name}</b>
                <span className="dv-dim">
                  {plural(d.fileCount, "file")}, {formatSize(d.totalBytes)} · {d.memberCount === 1 ? "just you" : `${formatCount(d.memberCount)} people`}
                </span>
              </button>
              {d.role === "owner" ? <Badge tone="accent">Yours</Badge> : <Badge>Shared with you</Badge>}
              <RenameButton drive={d} onRename={() => setEditing(d.id)} />
            </li>
          )
        )}
      </ul>
      <p className="dv-dim dv-set__note">To invite people, see who&apos;s in a drive or leave one, open it and press Invite or People.</p>
    </div>
  );
}

const plural = (n: number, one: string) => `${formatCount(n)} ${n === 1 ? one : `${one}s`}`;

function RenameButton({ drive, onRename }: { drive: Drive; onRename: () => void }) {
  const { backend } = useDrive();
  if (drive.role !== "owner" || !backend.renameDrive) return <span className="dv-set__gap" />;
  return (
    <Button size="s" variant="quiet" icon="rename" onClick={onRename} aria-label={`Rename ${drive.name}`}>
      Rename
    </Button>
  );
}

function RenameDrive({ drive, onDone }: { drive: Drive; onDone: () => void }) {
  const { backend, reloadDrives, refresh } = useDrive();
  const toast = useToast();
  const [name, setName] = useState(drive.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await backend.renameDrive?.(drive.id, name.trim());
      reloadDrives();
      refresh(drive.id);
      toast.show({ icon: "check", message: `Renamed to “${name.trim()}”` });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="dv-set__form" onSubmit={(e) => void submit(e)}>
      <TextField
        label={`New name for ${drive.name}`}
        value={name}
        onChange={(e) => {
          setName(e.currentTarget.value);
          setError(null);
        }}
        error={error ?? undefined}
        autoFocus
        className="dv-set__grow"
      />
      <div className="dv-set__btns">
        <Button size="s" onClick={onDone}>
          Cancel
        </Button>
        <Button size="s" type="submit" variant="primary" busy={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}

function BotServers() {
  const { links, backend, openDialog } = useDrive();
  const res = useChannels();
  const toast = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  if (res.loading) return <Skeleton width="50%" height={12} />;
  if (!res.data) return <LoadFailed what="Your bot servers" error={res.error} onRetry={res.reload} size="s" />;
  const { bots, vault } = res.data;
  const remove = (b: BotServer) =>
    openDialog({
      kind: "confirm",
      title: `Remove ${b.guildName || b.guildId}?`,
      body: "DiscVault stops using this bot. Files already in its channels stay in Discord.",
      confirm: "Remove",
      danger: true,
      onConfirm: async () => {
        try {
          await backend.removeBotServer?.(b.guildId);
          toast.show({ icon: "check", message: `Removed ${b.guildName || b.guildId}` });
        } catch (err) {
          toast.show({ tone: "warn", icon: "warn", message: `Couldn't remove it. ${err instanceof Error ? err.message : String(err)}` });
        }
        res.reload();
      },
    });
  return (
    <div className="dv-set__stack">
      {bots.length ? (
        <ul className="dv-set__list">
          {bots.map((b) =>
            editing === b.guildId ? (
              <li key={b.guildId} className="dv-set__item">
                <BotForm bot={b} onDone={() => setEditing(null)} onSaved={res.reload} />
              </li>
            ) : (
              <li key={b.guildId} className="dv-set__item">
                <span className="dv-set__t">
                  <b>{b.guildName || b.guildId}</b>
                  <span className="dv-dim">
                    Bot @{b.botUsername || "unknown"} · {b.vaultChannelIds.length === 1 ? "1 channel" : `${b.vaultChannelIds.length} channels`} · server {b.guildId}
                  </span>
                </span>
                {backend.saveBotServer ? (
                  <Button size="s" variant="quiet" icon="rename" onClick={() => setEditing(b.guildId)} aria-label={`Edit ${b.guildName || b.guildId}`}>
                    Edit
                  </Button>
                ) : null}
                {backend.removeBotServer ? (
                  <Button size="s" variant="quiet" icon="trash" onClick={() => remove(b)} aria-label={`Remove ${b.guildName || b.guildId}`}>
                    Remove
                  </Button>
                ) : null}
              </li>
            )
          )}
        </ul>
      ) : (
        <p className="dv-set__p">
          {vault ? "No bot servers. You don't need one: your vault channel above is enough." : "No servers connected yet. Pick the channel above to start."}
        </p>
      )}
      {links.addBot ? (
        <div className="dv-set__btns">
          <Button size="s" icon="plus" onClick={() => go(links.addBot)}>
            Add a bot server
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function BotForm({ bot, onDone, onSaved }: { bot: BotServer; onDone: () => void; onSaved: () => void }) {
  const { backend } = useDrive();
  const [form, setForm] = useState({ guildId: bot.guildId, vaultChannelIds: bot.vaultChannelIds.join(", "), manifestChannelId: bot.manifestChannelId });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await backend.saveBotServer?.({
        guildId: form.guildId.trim(),
        vaultChannelIds: form.vaultChannelIds
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
        manifestChannelId: form.manifestChannelId.trim(),
      });
      onSaved();
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="dv-set__form" onSubmit={(e) => void submit(e)}>
      <b>{bot.guildName || bot.guildId}</b>
      <TextField label="Server ID" value={form.guildId} onChange={(e) => setForm({ ...form, guildId: e.currentTarget.value })} />
      <TextField label="Vault channel IDs" value={form.vaultChannelIds} onChange={(e) => setForm({ ...form, vaultChannelIds: e.currentTarget.value })} />
      <TextField
        label="Manifest channel ID"
        value={form.manifestChannelId}
        onChange={(e) => setForm({ ...form, manifestChannelId: e.currentTarget.value })}
        error={error ?? undefined}
      />
      <div className="dv-set__btns">
        <Button size="s" onClick={onDone}>
          Cancel
        </Button>
        <Button size="s" type="submit" variant="primary" busy={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}

/* --------------------------------------------------------------- transfers */

function DownloadFolder() {
  const { backend } = useDrive();
  const app = useAppSettings();
  const toast = useToast();
  const folder = app.data?.downloadFolder ?? null;
  const pick = async () => {
    try {
      const to = await backend.pickDownloadFolder?.();
      if (!to) return;
      const err = await app.change({ downloadFolder: to });
      if (err) toast.show({ tone: "warn", icon: "warn", message: `Couldn't change the download folder. ${err}` });
    } catch (err) {
      toast.show({ tone: "warn", icon: "warn", message: `Couldn't open the folder picker. ${err instanceof Error ? err.message : String(err)}` });
    }
  };
  return (
    <div className="dv-set__btns">
      <span className="dv-set__path" title={folder ?? undefined}>
        <Icon name="folder" size={16} />
        <span>{folder ?? "Downloads"}</span>
      </span>
      {backend.pickDownloadFolder ? (
        <Button size="s" onClick={() => void pick()}>
          Change
        </Button>
      ) : null}
      {folder ? (
        <Button size="s" variant="quiet" onClick={() => void app.change({ downloadFolder: null })}>
          Use Downloads
        </Button>
      ) : null}
    </div>
  );
}

/* ----------------------------------------------------------------- updates */

function updateLine(u: UpdateStatus): ReactNode {
  switch (u.state) {
    case "checking":
      return "Looking for a newer version…";
    case "available":
      return `DiscVault ${u.latest} is out.`;
    case "downloading":
      return `Downloading DiscVault ${u.latest}…`;
    case "ready":
      return `DiscVault ${u.latest} is ready. It installs when DiscVault restarts.`;
    case "failed":
      return u.error ?? "The update check didn't work.";
    case "up-to-date":
      return u.checkedAt ? `Up to date. Checked ${formatDate(u.checkedAt)}.` : "Up to date.";
    default:
      return u.checkedAt ? `Checked ${formatDate(u.checkedAt)}.` : "Not checked yet.";
  }
}

function UpdatesBlock() {
  const { backend, store } = useDrive();
  const res = useUpdates();
  const toast = useToast();
  if (res.loading) return <Skeleton width="40%" height={12} />;
  const u = res.data;
  if (!u) return <LoadFailed what="Update status" error={res.error} onRetry={res.reload} size="s" />;
  const check = async () => {
    try {
      const next = await backend.checkForUpdates?.();
      if (next) store.set<UpdateStatus>("updates", () => next);
    } catch (err) {
      toast.show({ tone: "warn", icon: "warn", message: `Couldn't check for updates. ${err instanceof Error ? err.message : String(err)}` });
    }
  };
  const busy = u.state === "checking" || u.state === "downloading";
  return (
    <div className="dv-set__stack">
      <div className="dv-set__btns">
        <span className="dv-set__t dv-set__grow">
          <b>DiscVault {u.version}</b>
          <span className={cx("dv-dim", u.state === "failed" && "dv-set__bad")} role="status">
            {updateLine(u)}
          </span>
        </span>
        {u.state === "ready" ? (
          <Button size="s" variant="primary" icon="refresh" onClick={() => void backend.installUpdate?.()}>
            Restart to update
          </Button>
        ) : (
          <Button size="s" icon="refresh" busy={busy} onClick={() => void check()}>
            {u.state === "failed" ? "Try again" : "Check now"}
          </Button>
        )}
      </div>
      {u.state === "downloading" ? (
        <ProgressBar label={`DiscVault ${u.latest ?? ""} download`} value={u.progress ?? 0} valueText={`${Math.round((u.progress ?? 0) * 100)}%`} />
      ) : null}
      {u.notesUrl && (u.state === "ready" || u.state === "downloading" || u.state === "available") ? (
        <a className="dv-set__a" href={u.notesUrl} target="_blank" rel="noreferrer">
          What&apos;s new
        </a>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------- about */

function About() {
  const { links } = useDrive();
  const u = useUpdates().data;
  return (
    <div className="dv-set__stack">
      <p className="dv-set__p">
        DiscVault keeps your files in Discord channels you own, split into 9 MB pieces, and puts them back together when you download.
        Its own server keeps only the list of files and who can open them.
      </p>
      <div className="dv-set__btns">
        {u ? <span className="dv-dim">Version {u.version}</span> : null}
        {links.help ? (
          <Button size="s" icon="info" onClick={() => go(links.help)}>
            How DiscVault works
          </Button>
        ) : null}
      </div>
    </div>
  );
}
