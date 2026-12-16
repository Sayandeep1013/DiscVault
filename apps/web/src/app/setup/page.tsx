"use client";

import { Button, Icon, TextField } from "@discvault/ui";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { connectMessage } from "@/lib/messages";
import { ChannelSteps } from "@/site/ChannelSteps";
import { botIdFromToken, botInviteUrl, CODES_HREF, DISCORD_DEVELOPERS_HREF } from "@/site/links";
import { LinkButton, Section, SiteFrame } from "@/site/SiteFrame";

function SetupContent() {
  const params = useSearchParams();
  // The bot way is advanced; it opens by itself when asked for (Settings, "Add a bot server") or when
  // an old share code filled in the channel ids.
  const prefilled = Boolean(params?.get("guildId") || params?.get("vaultChannelIds") || params?.get("manifestChannelId"));
  const [advanced, setAdvanced] = useState(prefilled || params?.get("advanced") === "1");
  const [form, setForm] = useState({
    botToken: "",
    guildId: params?.get("guildId") ?? "",
    vaultChannelIds: params?.get("vaultChannelIds") ?? "",
    manifestChannelId: params?.get("manifestChannelId") ?? "",
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  useEffect(() => {
    const e = params?.get("connect_error");
    if (e) setConnectError(connectMessage(e, params?.get("wait") ?? null));
  }, [params]);

  const botId = botIdFromToken(form.botToken);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setError(null);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const vaultChannelIds = form.vaultChannelIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!vaultChannelIds.length) throw new Error("Enter at least one vault channel ID");
      const res = await fetch("/api/user/bot-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, vaultChannelIds }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? "Saving didn't work");
      window.location.assign("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SiteFrame>
      <h1 className="dv-site__h1 dv-title">Choose where your files go</h1>
      <p className="dv-site__lead">DiscVault keeps your files in a channel of a Discord server you own, cut into 9 MB pieces.</p>
      {connectError ? (
        <p className="dv-site__alert" role="alert">
          <Icon name="warn" size={16} />
          <span>{connectError}</span>
        </p>
      ) : null}
      <Section title="Pick your vault channel" id="pick-channel">
        <ChannelSteps />
      </Section>
      <section className="dv-site__sec">
        <details id="advanced" open={advanced} onToggle={(e) => setAdvanced((e.currentTarget as HTMLDetailsElement).open)}>
          <summary>Advanced: use your own bot</summary>
          <div className="dv-site__details-body">
            <p className="dv-site__p">
              Only needed for the command-line tool, or for files bigger than 100 MB from the website. You make a bot in Discord&apos;s developer
              portal and paste its token here.
            </p>
            <p className="dv-site__p">
              Got an old share code starting with <code>DISCVAULT:</code>? <Link href={CODES_HREF}>Open it here</Link> to fill in the ids below.
            </p>
            <ol className="dv-site__steps">
              <li>
                <b>Make the bot</b>
                <p>
                  In the developer portal: New Application, any name, Create. Then Bot, Reset Token, Copy. Leave the three Privileged Gateway
                  Intents off; DiscVault doesn&apos;t need them.
                </p>
                <LinkButton href={DISCORD_DEVELOPERS_HREF} external>
                  Open the developer portal
                </LinkButton>
              </li>
              <li>
                <b>Paste its token, and add it to your server</b>
                <p>The link below asks for exactly four permissions: View Channel, Send Messages, Attach Files and Read Message History.</p>
                <TextField
                  label="Bot token"
                  type="password"
                  autoComplete="off"
                  value={form.botToken}
                  onChange={set("botToken")}
                  error={form.botToken && !botId ? "That doesn't look like a bot token. Copy it from the Bot tab, not the Client Secret." : undefined}
                  description={botId ? `Bot ${botId}` : undefined}
                />
                {botId ? (
                  <div className="dv-site__row" style={{ marginTop: 10 }}>
                    <LinkButton href={botInviteUrl(botId)} external variant="primary">
                      Add the bot to your server
                    </LinkButton>
                  </div>
                ) : null}
              </li>
              <li>
                <b>Tell DiscVault the channels</b>
                <p>
                  Turn on Developer Mode in Discord (Settings, Advanced), make text channels for the pieces (say <code>vault-001</code>) and one
                  called <code>manifests</code>, then right-click to copy their IDs.
                </p>
                <form className="dv-site__form" onSubmit={(e) => void save(e)}>
                  <TextField label="Server ID" value={form.guildId} onChange={set("guildId")} autoComplete="off" />
                  <TextField
                    label="Vault channel IDs"
                    description="One or more, separated by commas"
                    value={form.vaultChannelIds}
                    onChange={set("vaultChannelIds")}
                    autoComplete="off"
                  />
                  <TextField label="Manifest channel ID" value={form.manifestChannelId} onChange={set("manifestChannelId")} autoComplete="off" />
                  {error ? (
                    <p className="dv-site__alert" role="alert">
                      <Icon name="warn" size={16} />
                      <span>{error}</span>
                    </p>
                  ) : null}
                  <div className="dv-site__row">
                    <Button
                      type="submit"
                      variant="primary"
                      busy={saving}
                      disabled={!botId || !form.guildId || !form.vaultChannelIds || !form.manifestChannelId}
                      disabledReason="Fill in the token and the three IDs first"
                    >
                      Check the bot and save
                    </Button>
                  </div>
                </form>
              </li>
            </ol>
          </div>
        </details>
      </section>
    </SiteFrame>
  );
}

export default function SetupPage() {
  return (
    <Suspense>
      <SetupContent />
    </Suspense>
  );
}
