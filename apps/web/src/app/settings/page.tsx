"use client";

import { Avatar, Button, Dialog, Icon, SegmentedControl, SkeletonRows, type Theme } from "@discvault/ui";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { connectMessage } from "@/lib/messages";
import { type VaultChannelInfo, VaultChannelInfoView } from "@/site/ChannelSteps";
import { type BotServer, BotRows, type DriveSummary, DriveRows, LoadFailedRow } from "@/site/settings-parts";
import { loginHref } from "@/site/links";
import { signOutHere } from "@/site/session";
import { Section, SiteFrame } from "@/site/SiteFrame";

interface Me {
  authenticated: boolean;
  username?: string;
  avatarUrl?: string | null;
}

async function errorOf(res: Response): Promise<string> {
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  return data.error ?? `HTTP ${res.status}`;
}

const THEMES = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

export default function SettingsPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [config, setConfig] = useState<{ servers: BotServer[]; vault: VaultChannelInfo | null } | null>(null);
  const [drives, setDrives] = useState<DriveSummary[] | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<BotServer | null>(null);
  const [theme, setTheme] = useState<Theme>("system");
  // What didn't load: shown with Try again, never a skeleton that waits forever.
  const [failed, setFailed] = useState<{ me?: boolean; config?: boolean; drives?: boolean }>({});
  const [signOutError, setSignOutError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed({});
    const meRes = await fetch("/api/auth/me").catch(() => null);
    if (meRes?.status === 401) {
      window.location.replace(loginHref(window.location.pathname));
      return;
    }
    const meData = (await meRes?.json().catch(() => null)) as Me | null;
    if (!meRes?.ok || !meData) {
      setFailed({ me: true, config: true, drives: true });
      return;
    }
    if (!meData.authenticated) {
      window.location.replace(loginHref(window.location.pathname));
      return;
    }
    setMe(meData);
    const [c, s] = await Promise.all([fetch("/api/user/bot-config").catch(() => null), fetch("/api/v2/servers").catch(() => null)]);
    const cd = (await c?.json().catch(() => null)) as { servers?: BotServer[]; vault?: VaultChannelInfo | null } | null;
    const configOk = !!c?.ok && !!cd && Array.isArray(cd.servers);
    if (configOk && cd?.servers) setConfig({ servers: cd.servers, vault: cd.vault ?? null });
    const sd = (await s?.json().catch(() => null)) as { servers?: DriveSummary[] } | null;
    if (s?.ok && sd?.servers) setDrives(sd.servers);
    setFailed({ config: !configOk, drives: !(s?.ok && sd?.servers) });
  }, []);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const e = q.get("connect_error");
    if (e) setConnectError(connectMessage(e, q.get("wait")));
    try {
      const t = window.localStorage.getItem("dv-theme");
      if (t === "light" || t === "dark" || t === "system") setTheme(t);
    } catch {
      /* ignore */
    }
    void load();
  }, [load]);

  const pickTheme = (t: string) => {
    setTheme(t as Theme);
    try {
      window.localStorage.setItem("dv-theme", t);
    } catch {
      /* ignore */
    }
    window.location.reload();
  };

  const rename = async (d: DriveSummary, name: string): Promise<string | null> => {
    const res = await fetch(`/api/v2/servers/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) return errorOf(res);
    setDrives((list) => list?.map((x) => (x.id === d.id ? { ...x, name } : x)) ?? list);
    return null;
  };

  const saveBot = async (_guildId: string, next: { guildId: string; vaultChannelIds: string[]; manifestChannelId: string }) => {
    const res = await fetch("/api/user/bot-config/patch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(next),
    });
    if (!res.ok) return errorOf(res);
    await load();
    return null;
  };

  const removeBot = async (s: BotServer) => {
    setRemoveError(null);
    const res = await fetch(`/api/user/bot-config?guildId=${encodeURIComponent(s.guildId)}`, { method: "DELETE" });
    if (!res.ok) setRemoveError(await errorOf(res));
    setRemoving(null);
    await load();
  };

  const signOut = async () => {
    setSignOutError(null);
    const err = await signOutHere(window.fetch.bind(window), window.localStorage);
    if (err) setSignOutError(err);
    else window.location.assign(loginHref(window.location.pathname));
  };
  const retry = (
    <Button size="s" icon="refresh" onClick={() => void load()}>
      Try again
    </Button>
  );

  return (
    <SiteFrame>
      <h1 className="dv-site__h1 dv-title">Settings</h1>
      {connectError ? (
        <p className="dv-site__alert" role="alert">
          <Icon name="warn" size={16} />
          <span>{connectError}</span>
        </p>
      ) : null}

      <Section title="Account" id="account">
        {me ? (
          <div className="dv-site__row">
            <Avatar name={me.username ?? "You"} src={me.avatarUrl ?? undefined} size={38} decorative />
            <span className="dv-site__t dv-site__grow">
              <b>{me.username}</b>
              <span>Signed in with Discord</span>
            </span>
            <Button icon="logout" onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        ) : failed.me ? (
          <LoadFailedRow what="Your account" action={retry} />
        ) : (
          <SkeletonRows rows={1} label="Loading your account" />
        )}
        {signOutError ? (
          <p className="dv-site__alert" role="alert">
            <Icon name="warn" size={16} />
            <span>{signOutError}</span>
          </p>
        ) : null}
      </Section>

      <Section title="Your vault channel" id="vault-channel">
        {config ? (
          <VaultChannelInfoView vault={config.vault} />
        ) : failed.config ? (
          <LoadFailedRow what="Your channel" action={retry} />
        ) : (
          <SkeletonRows rows={2} label="Loading your channel" />
        )}
      </Section>

      <Section title="Your drives" id="drives">
        {drives ? (
          <DriveRows drives={drives} onRename={rename} />
        ) : failed.drives ? (
          <LoadFailedRow what="Your drives" action={retry} />
        ) : (
          <SkeletonRows rows={2} label="Loading your drives" />
        )}
        <p className="dv-site__p" style={{ marginTop: 12 }}>
          To invite people, see who&apos;s in a drive or leave one, open it and press Invite or People.
        </p>
      </Section>

      <Section title="Appearance" id="appearance">
        <SegmentedControl label="Theme" value={theme} onChange={pickTheme} options={THEMES} />
      </Section>

      <Section
        title="Bot servers (advanced)"
        id="bots"
        aside={
          <Link href="/setup?advanced=1" className="dv-btn dv-btn--secondary dv-btn--s">
            <span className="dv-btn__label">Add a bot server</span>
          </Link>
        }
      >
        {removeError ? (
          <p className="dv-site__alert" role="alert">
            <Icon name="warn" size={16} />
            <span>{removeError}</span>
          </p>
        ) : null}
        {config ? (
          <BotRows servers={config.servers} hasVaultChannel={config.vault !== null} onSave={saveBot} onRemove={setRemoving} />
        ) : failed.config ? (
          <LoadFailedRow what="Your bot servers" action={retry} />
        ) : (
          <SkeletonRows rows={1} label="Loading bot servers" />
        )}
      </Section>

      <Dialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        role="alertdialog"
        title={`Remove ${removing?.guildName || removing?.guildId || "this server"}?`}
        description="DiscVault stops using this bot. Files already in its channels stay in Discord."
        size="s"
        footer={
          <>
            <Button onClick={() => setRemoving(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => removing && void removeBot(removing)}>
              Remove
            </Button>
          </>
        }
      />
    </SiteFrame>
  );
}
