"use client";
import { Avatar, IconButton, MenuButton, type MenuEntry, SearchTrigger, StatusPill, type Theme } from "@discvault/ui";
import type { Ref } from "react";
import { useActions } from "../app/actions";
import { useDrive } from "../app/context";
import { useKeys } from "../app/keys";
import { useAccountMenu } from "./Rail";

const THEME_ICON = { light: "sun", dark: "moon", system: "monitor" } as const;
const THEME_LABEL = { light: "Light", dark: "Dark", system: "System" } as const;

/**
 * Search, then only what needs you: the connection when it isn't there, Transfers while something
 * moves or failed, and the account menu (settings, theme, shortcuts, help, sign out). On a phone
 * that's [menu] [search] [avatar], with nothing off-screen.
 */
export function TopBar({ onMenu, menuOpen, menuRef }: { onMenu?: () => void; menuOpen?: boolean; menuRef?: Ref<HTMLButtonElement> }) {
  const { me, connection, openDialog, transfers, panel, setPanel, theme, setTheme, links, nav } = useDrive();
  const actions = useActions();
  const keys = useKeys();
  const active = transfers.filter((t) => t.status === "running" || t.status === "queued").length;
  const failed = transfers.filter((t) => t.status === "failed").length;
  // Stopped part way (the app closed): they wait for Resume in the panel.
  const paused = transfers.filter((t) => t.status === "paused").length;
  // Several accounts: the same menu as the sidebar's switcher (it has its own Sign out entries).
  const accounts = useAccountMenu();

  const account: MenuEntry[] = [
    ...(accounts.length ? accounts : [{ type: "heading" as const, label: me ? `Signed in as ${me.name}` : "Not signed in" }]),
    ...(accounts.length ? [{ type: "separator" as const }] : []),
    { id: "settings", label: "Settings", icon: "settings", keys: "Ctrl+,", onSelect: () => nav.go({ view: "settings" }) },
    ...(links.classic ? [{ id: "classic", label: "Back to the classic site", icon: "external" as const, onSelect: () => go(links.classic) }] : []),
    {
      id: "transfers",
      label: active
        ? `Transfers (${active} moving)`
        : failed
          ? `Transfers (${failed} failed)`
          : paused
            ? `Transfers (${paused} stopped)`
            : "Transfers",
      icon: "transfer",
      keys: keys.transfers,
      onSelect: () => setPanel("transfers"),
    },
    { type: "separator" },
    { type: "heading", label: "Theme" },
    ...(["light", "dark", "system"] as Theme[]).map(
      (t): MenuEntry => ({ id: `theme-${t}`, label: THEME_LABEL[t], icon: THEME_ICON[t], checked: theme === t, onSelect: () => setTheme(t) })
    ),
    { type: "separator" },
    { id: "keys", label: "Keyboard shortcuts", icon: "keyboard", keys: keys.help, onSelect: () => openDialog({ kind: "keys" }) },
    ...(links.help ? [{ id: "help", label: "Help", icon: "info" as const, onSelect: () => go(links.help) }] : []),
    ...(accounts.some((e) => e.type !== "heading" && e.type !== "separator" && e.id === "signout-all")
      ? []
      : [
          { type: "separator" as const },
          {
            id: "signout",
            label: "Sign out",
            icon: "logout" as const,
            onSelect: () => void actions.signOut(),
          },
        ]),
  ];

  return (
    <div className="dv-app__top">
      {onMenu ? (
        <IconButton ref={menuRef} icon="menu" label="Folders and drives" className="dv-app__menu" aria-expanded={!!menuOpen} onClick={onMenu} />
      ) : null}
      <SearchTrigger onClick={() => openDialog({ kind: "palette" })} className="dv-app__search" />
      <span className="dv-app__grow" />
      {connection !== "connected" ? (
        <StatusPill
          status={connection}
          detail="showing saved files"
          label={connection === "offline" ? "Can't reach DiscVault" : undefined}
          className="dv-app__status"
        />
      ) : null}
      {active || failed || paused ? (
        <IconButton
          icon="transfer"
          label={
            active ? `Transfers: ${active} moving` : failed ? `Transfers: ${failed} failed` : `Transfers: ${paused} stopped, Resume in Transfers`
          }
          keys={keys.transfers}
          badge={active || failed || paused}
          pressed={panel === "transfers"}
          onClick={() => setPanel(panel === "transfers" ? null : "transfers")}
          className="dv-app__tx"
        />
      ) : null}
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
