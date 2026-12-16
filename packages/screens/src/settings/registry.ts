import type { AppSettings, Capabilities } from "@discvault/drive";
import type { IconName } from "@discvault/ui";

/**
 * Every setting Settings can show, in one list (T5): the Settings screen draws from it, its own
 * search filters it, and Ctrl+K lists each one by its label and words. A setting shows only when
 * the backend has what it needs (`when`), so the website and the desktop app share one screen.
 */

export type SectionId = "accounts" | "drives" | "appearance" | "transfers" | "startup" | "updates" | "keys" | "about";

export interface SectionDef {
  id: SectionId;
  title: string;
  icon: IconName;
}

export const SECTIONS: readonly SectionDef[] = [
  { id: "accounts", title: "Accounts", icon: "users" },
  { id: "drives", title: "Drives and channels", icon: "drive" },
  { id: "appearance", title: "Appearance", icon: "sun" },
  { id: "transfers", title: "Transfers", icon: "transfer" },
  { id: "startup", title: "Startup and tray", icon: "power" },
  { id: "updates", title: "Updates", icon: "refresh" },
  { id: "keys", title: "Keyboard shortcuts", icon: "keyboard" },
  { id: "about", title: "About", icon: "info" },
];

/** What decides whether a setting shows. */
export interface SettingsEnv {
  caps: Capabilities;
  /** Which optional backend methods exist. */
  has: {
    channels: boolean;
    renameDrive: boolean;
    addAccount: boolean;
    switchAccount: boolean;
    updates: boolean;
    pickDownloadFolder: boolean;
  };
  /** The app's own settings (desktop); undefined while loading or when the backend has none. */
  app: AppSettings | undefined;
  /** Several accounts signed in. */
  many: boolean;
  /** The host has a page for old DISCVAULT: codes. */
  codes: boolean;
}

export interface SettingDef {
  id: string;
  section: SectionId;
  label: string;
  /** One line under the label. A function when it names the system: Windows on the desktop app (it has local paths), "your device" on the website. */
  description?: string | ((desktop: boolean) => string);
  /** More words that find it ("dark mode" finds Theme). */
  words?: string;
  /** "row": label left, control right. "block": the control under the label (lists, panels). */
  layout?: "row" | "block";
  when?: (env: SettingsEnv) => boolean;
}

const hasKey = (k: keyof AppSettings) => (env: SettingsEnv) => env.app !== undefined && env.app[k] !== undefined;

export const SETTINGS: readonly SettingDef[] = [
  {
    id: "accounts.list",
    section: "accounts",
    label: "Signed-in accounts",
    description: "The Discord accounts DiscVault uses here.",
    words: "account discord profile user switch sign out who",
    layout: "block",
  },
  {
    id: "accounts.add",
    section: "accounts",
    label: "Add another account",
    description: "Keep a second Discord account signed in too, and switch between them.",
    words: "second sign in login account multiple",
    when: (e) => e.caps.multiAccount && e.has.addAccount,
  },
  {
    id: "accounts.signout",
    section: "accounts",
    label: "Sign out",
    description: "This browser forgets your files. They stay in Discord.",
    words: "log out leave session account",
  },
  {
    id: "drives.vault",
    section: "drives",
    label: "Vault channel",
    description: "Where your uploads go: a channel in a Discord server you own.",
    words: "channel discord server webhook pick change upload where storage",
    layout: "block",
    when: (e) => e.has.channels,
  },
  {
    id: "drives.list",
    section: "drives",
    label: "Your drives",
    description: "Every drive you're in. Rename the ones you own.",
    words: "drive server rename shared storage space used",
    layout: "block",
  },
  {
    id: "drives.bots",
    section: "drives",
    label: "Bot servers (advanced)",
    description: "Servers reached through a bot of your own, the older way.",
    words: "bot token guild manifest advanced channel ids",
    layout: "block",
    when: (e) => e.has.channels,
  },
  {
    id: "drives.codes",
    section: "drives",
    label: "Old share codes",
    description: "Open or import a DISCVAULT: code from the first version of the app.",
    words: "code discvault import legacy share old",
    when: (e) => e.codes,
  },
  {
    id: "appearance.theme",
    section: "appearance",
    label: "Theme",
    description: (desktop) => `Light, dark, or the same as ${desktop ? "Windows" : "your device"}.`,
    words: "dark light mode colours colors night system windows appearance",
  },
  {
    id: "appearance.density",
    section: "appearance",
    label: "Row height",
    description: "Compact fits more files on screen.",
    words: "density compact comfortable spacing dense rows",
  },
  {
    id: "appearance.motion",
    section: "appearance",
    label: "Reduce motion",
    description: (desktop) => `Fewer animations. ${desktop ? "Windows'" : "Your device's"} own setting is always respected too.`,
    words: "animation movement accessibility calm",
  },
  {
    id: "appearance.view",
    section: "appearance",
    label: "Show files as",
    description: "A list with columns, or a grid of tiles.",
    words: "list grid tiles view layout thumbnails",
  },
  {
    id: "transfers.parallel",
    section: "transfers",
    label: "Parallel transfers",
    description: "How many files move at once. Each file still sends its pieces in order.",
    words: "simultaneous concurrent uploads downloads speed at once queue",
    when: hasKey("parallelTransfers"),
  },
  {
    id: "transfers.folder",
    section: "transfers",
    label: "Download folder",
    description: "Where downloads are saved.",
    words: "location save path directory downloads",
    layout: "block",
    when: hasKey("downloadFolder"),
  },
  {
    id: "transfers.ask",
    section: "transfers",
    label: "Ask where to save each download",
    description: "Pick a folder every time, instead of the download folder.",
    words: "prompt location every time choose",
    when: hasKey("askWhereToSave"),
  },
  {
    id: "startup.windows",
    section: "startup",
    label: "Start with Windows",
    description: "DiscVault opens when you sign in to Windows, so uploads carry on.",
    words: "startup boot login launch automatically",
    when: hasKey("startWithWindows"),
  },
  {
    id: "startup.minimized",
    section: "startup",
    label: "Start in the tray",
    description: "Open without a window; click the tray icon to show it.",
    words: "minimized hidden background quiet",
    when: hasKey("startMinimized"),
  },
  {
    id: "startup.tray",
    section: "startup",
    label: "Keep running in the tray when closed",
    description: "Closing the window doesn't stop transfers. Quit from the tray icon.",
    words: "close background minimize quit exit",
    when: hasKey("closeToTray"),
  },
  {
    id: "updates.version",
    section: "updates",
    label: "Version and updates",
    description: "Which DiscVault this is, and whether a newer one is out.",
    words: "check update new release upgrade install restart",
    layout: "block",
    when: (e) => e.caps.updates && e.has.updates,
  },
  {
    id: "updates.channel",
    section: "updates",
    label: "Update channel",
    description: "Beta gets new versions first, before everyone else.",
    words: "beta stable early preview test",
    when: (e) => e.caps.updates && hasKey("updateChannel")(e),
  },
  {
    id: "updates.auto",
    section: "updates",
    label: "Download updates by themselves",
    description: "They install the next time DiscVault starts. Nothing restarts without asking.",
    words: "automatic auto background install",
    when: (e) => e.caps.updates && hasKey("autoUpdate")(e),
  },
  {
    id: "keys.single",
    section: "keys",
    label: "Shortcuts without Ctrl or Alt",
    description: "Keys like / and ? work anywhere on the page. Turn them off if they get in your way.",
    words: "single key letter shift slash question accessibility typing",
  },
  {
    id: "keys.list",
    section: "keys",
    label: "Keyboard shortcuts",
    description: "Every key the drive knows. Press Ctrl+/ any time to see them.",
    words: "keys hotkeys keyboard",
    layout: "block",
  },
  {
    id: "about.app",
    section: "about",
    label: "About DiscVault",
    description: "How your files are kept, and where to get help.",
    words: "version help pieces privacy discord how works",
    layout: "block",
  },
];

/** The settings this backend has. */
export function visibleSettings(env: SettingsEnv): SettingDef[] {
  return SETTINGS.filter((s) => !s.when || s.when(env));
}

/** Sections with at least one visible setting, in order. */
export function visibleSections(env: SettingsEnv): SectionDef[] {
  const shown = new Set(visibleSettings(env).map((s) => s.section));
  return SECTIONS.filter((s) => shown.has(s.id));
}

/** Every word of `q` is in the label, the description, the words or the section's title. */
/** A setting's line under its label, for the desktop app or the website. */
export function describe(s: SettingDef, desktop: boolean): string {
  return typeof s.description === "function" ? s.description(desktop) : (s.description ?? "");
}

export function settingMatches(s: SettingDef, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const section = SECTIONS.find((x) => x.id === s.section)?.title ?? "";
  const hay = `${s.label} ${describe(s, true)} ${describe(s, false)} ${s.words ?? ""} ${section}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

export const sectionTitle = (id: SectionId): string => SECTIONS.find((s) => s.id === id)?.title ?? id;
