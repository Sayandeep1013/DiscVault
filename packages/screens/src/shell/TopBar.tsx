"use client";
import { Avatar, IconButton, MenuButton, type MenuEntry, SearchTrigger, StatusPill, type Theme } from "@discvault/ui";
import { useDrive } from "../app/context";

const THEME_ICON = { light: "sun", dark: "moon", system: "monitor" } as const;

export function TopBar({ onMenu }: { onMenu?: () => void }) {
  const { me, connection, openDialog, transfers, panel, setPanel, theme, setTheme, backend, links, store } = useDrive();
  const active = transfers.filter((t) => t.status === "running" || t.status === "queued").length;
  const failed = transfers.filter((t) => t.status === "failed").length;

  const account: MenuEntry[] = [
    { type: "heading", label: me ? `Signed in as ${me.name}` : "Not signed in" },
    ...(links.settings ? [{ id: "settings", label: "Settings", icon: "settings" as const, keys: "Ctrl+,", onSelect: () => go(links.settings) }] : []),
    ...(links.classic ? [{ id: "classic", label: "Back to the classic site", icon: "external" as const, onSelect: () => go(links.classic) }] : []),
    { id: "keys", label: "Keyboard shortcuts", icon: "keyboard", keys: "?", onSelect: () => openDialog({ kind: "keys" }) },
    ...(links.help ? [{ id: "help", label: "Help", icon: "info" as const, onSelect: () => go(links.help) }] : []),
    { type: "separator" },
    {
      id: "signout",
      label: "Sign out",
      icon: "logout",
      onSelect: () => {
        void backend.signOut().then(() => {
          store.clear();
          go(backend.signInUrl() ?? undefined);
        });
      },
    },
  ];

  return (
    <div className="dv-app__top">
      {onMenu ? <IconButton icon="menu" label="Folders and drives" className="dv-app__menu" onClick={onMenu} /> : null}
      <SearchTrigger onClick={() => openDialog({ kind: "palette" })} className="dv-app__search" />
      <span className="dv-app__grow" />
      <StatusPill
        status={connection}
        detail={connection === "connecting" ? "showing saved files" : connection === "offline" ? "showing saved files" : undefined}
        label={connection === "offline" ? "Can't reach DiscVault" : undefined}
        className="dv-app__status"
      />
      <IconButton
        icon="transfer"
        label="Transfers"
        keys="Ctrl+J"
        badge={active || failed || undefined}
        pressed={panel === "transfers"}
        onClick={() => setPanel(panel === "transfers" ? null : "transfers")}
      />
      <IconButton icon="keyboard" label="Keyboard shortcuts" keys="?" onClick={() => openDialog({ kind: "keys" })} />
      <MenuButton
        iconOnly
        icon={THEME_ICON[theme]}
        label="Theme"
        items={(["light", "dark", "system"] as Theme[]).map((t) => ({
          id: t,
          label: t === "system" ? "Same as Windows" : t === "light" ? "Light" : "Dark",
          checked: theme === t,
          onSelect: () => setTheme(t),
        }))}
      />
      <MenuButton
        iconOnly
        icon={<Avatar name={me?.name ?? "?"} size={30} src={me?.avatarUrl ?? undefined} decorative />}
        label={me ? `${me.name}: account` : "Account"}
        items={account}
        placement="bottom-end"
        className="dv-app__me"
      />
    </div>
  );
}

function go(href: string | undefined) {
  if (href && typeof window !== "undefined") window.location.assign(href);
}
