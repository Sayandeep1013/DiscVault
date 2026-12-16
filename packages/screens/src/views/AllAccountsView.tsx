"use client";
import type { Drive, DriveItem, FromAccount, SignedInAccount } from "@discvault/drive";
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
  initials,
  kindIcon,
  kindOf,
  MenuButton,
  plural,
  SkeletonRows,
} from "@discvault/ui";
import type { ReactNode } from "react";
import { useActions } from "../app/actions";
import { useAccounts, useAllAccounts, useDrive } from "../app/context";
import type { Route } from "../app/routes";
import { LoadFailed } from "../parts/LoadFailed";

/** A small avatar and the account's name: whose this is. */
export function AccountBadge({ account, accounts }: { account: string; accounts: SignedInAccount[] }) {
  const a = accounts.find((x) => x.id === account);
  if (!a) return null;
  return (
    <span className="dv-acctbadge" title={`Through ${a.name}'s account`}>
      <Avatar name={a.name} src={a.avatarUrl ?? undefined} size={18} decorative />
      <span>{a.name}</span>
    </span>
  );
}

function Section({ id, title, count, children }: { id: string; title: string; count?: number; children: ReactNode }) {
  return (
    <section className="dv-all__sec" aria-labelledby={id}>
      <h2 id={id} className="dv-all__h">
        {title}
        {count ? <span className="dv-all__n">{formatCount(count)}</span> : null}
      </h2>
      {children}
    </section>
  );
}

function AllDriveCard({ drive, accounts }: { drive: FromAccount<Drive>; accounts: SignedInAccount[] }) {
  const actions = useActions();
  const owner = accounts.find((a) => a.id === drive.account);
  const others = drive.viaAccounts.filter((id) => id !== drive.account);
  const open = (account: string) => void actions.switchTo(account, { view: "drive", driveId: drive.id, path: [] });
  return (
    <div className="dv-drivecard">
      <button type="button" className="dv-drivecard__main" onClick={() => open(drive.account)}>
        <span className={cx("dv-app__glyph", "dv-drivecard__glyph", drive.role === "owner" && "is-own")}>{initials(drive.name)}</span>
        <span className="dv-drivecard__t">
          <b>{drive.name}</b>
          <span>
            {formatCount(drive.fileCount)} files · {formatSize(drive.totalBytes)} · {formatCount(drive.memberCount)} people
          </span>
        </span>
      </button>
      <span className="dv-drivecard__foot">
        <AccountBadge account={drive.account} accounts={accounts} />
        <Badge>{drive.role === "owner" ? `${owner?.name ?? "Your"}'s` : "Shared"}</Badge>
        {others.length ? (
          <MenuButton
            size="s"
            variant="quiet"
            icon="eye"
            label="Open as…"
            className="dv-drivecard__as"
            items={drive.viaAccounts.map((id) => {
              const a = accounts.find((x) => x.id === id);
              return {
                id: `as:${id}`,
                label: a?.name ?? id,
                sub: id === drive.account ? "Can do the most here" : "See it the way they do",
                lead: <Avatar name={a?.name ?? "?"} src={a?.avatarUrl ?? undefined} size={22} decorative />,
                onSelect: () => open(id),
              };
            })}
          />
        ) : null}
      </span>
    </div>
  );
}

/** One file or folder from Recent or Starred, with whose account it's from. */
function Row({ item, accounts, date, driveName }: { item: FromAccount<DriveItem>; accounts: SignedInAccount[]; date?: string; driveName?: string }) {
  const { now } = useDrive();
  const actions = useActions();
  const route: Route = actions.routeOf(item);
  const icon = item.kind === "folder" ? "folder" : kindIcon[kindOf(item.name)];
  const path = item.kind === "folder" ? item.path.split("/").slice(0, -1) : item.folderPath.split("/").filter(Boolean);
  const where = [driveName, ...path].filter(Boolean).join(" / ");
  return (
    <li>
      <button type="button" className="dv-all__row" onClick={() => void actions.switchTo(item.account, route)}>
        <span className="dv-all__ic" aria-hidden="true">
          <Icon name={icon} size={18} />
        </span>
        <span className="dv-all__t">
          <b>{item.name}</b>
          {where ? <span>{where}</span> : null}
        </span>
        <AccountBadge account={item.account} accounts={accounts} />
        <span className="dv-all__meta">
          {item.kind === "file" ? formatSize(item.size) : item.stats ? plural(item.stats.files, "file") : ""}
        </span>
        <span className="dv-all__meta dv-all__date">{date ? formatDate(date, now()) : ""}</span>
      </button>
    </li>
  );
}

/**
 * All accounts (T4): every signed-in account's drives, Recent and Starred together, each tagged with
 * its account. Opening something switches to the account it's from.
 */
export function AllAccountsView() {
  const { backend } = useDrive();
  const actions = useActions();
  const { accounts, many } = useAccounts();
  const all = useAllAccounts();

  const head = (
    <header className="dv-app__head">
      <div className="dv-app__titlerow">
        <div className="dv-app__titles">
          <h1 className="dv-title dv-app__h1">All accounts</h1>
          <div className="dv-app__nums">
            <span>Every drive of every account you're signed in with, in one place. Opening something uses the account it's from.</span>
          </div>
        </div>
        <div className="dv-app__actions">
          {backend.addAccount ? (
            <Button icon="userPlus" onClick={() => void actions.addAccount()}>
              Add another account
            </Button>
          ) : null}
        </div>
      </div>
    </header>
  );

  if (!many) {
    return (
      <div className="dv-app__content">
        {head}
        <EmptyState
          art="users"
          title="Only one account is signed in"
          actions={
            backend.addAccount ? (
              <Button variant="primary" icon="userPlus" onClick={() => void actions.addAccount()}>
                Add another account
              </Button>
            ) : (
              <Button onClick={() => window.history.back()}>Go back</Button>
            )
          }
        >
          {backend.addAccount
            ? "Sign in with a second Discord account to see both accounts' drives here together, and to open a shared drive the way the other account sees it."
            : "This app holds one account at a time. The desktop app can keep several signed in together."}
        </EmptyState>
      </div>
    );
  }

  const data = all.data;
  // Drive names from every account's drives: the active account may not be in the drive an item is from.
  const names = new Map((data?.drives ?? []).map((d) => [d.id, d.name]));
  return (
    <div className="dv-app__content">
      {head}
      <div className="dv-all">
        <ul className="dv-all__accounts" aria-label="Signed-in accounts">
          {accounts.map((a) => (
            <li key={a.id} className={cx("dv-all__acct", a.active && "is-active")}>
              <Avatar name={a.name} src={a.avatarUrl ?? undefined} size={34} decorative />
              <span className="dv-all__t">
                <b>{a.name}</b>
                <span>{data ? plural(data.drives.filter((d) => d.viaAccounts.includes(a.id) && d.id !== "other").length, "drive") : a.active ? "Using now" : "Signed in"}</span>
              </span>
              {a.active ? (
                <Badge tone="accent">Using now</Badge>
              ) : (
                <Button size="s" onClick={() => void actions.switchTo(a.id)}>
                  Switch
                </Button>
              )}
            </li>
          ))}
        </ul>
        {!data && all.error ? (
          <LoadFailed what="All accounts" error={all.error} onRetry={all.reload} />
        ) : !data ? (
          <SkeletonRows rows={6} label="Loading every account's drives" />
        ) : (
          <>
            <Section id="all-drives" title="Drives" count={data.drives.length}>
              {data.drives.length ? (
                <div className="dv-drivecards">
                  {data.drives.map((d) => (
                    <AllDriveCard key={`${d.id}@${d.account}`} drive={d} accounts={accounts} />
                  ))}
                </div>
              ) : (
                <EmptyState art="drive" size="s" title="No drives in any account yet">
                  Connect a channel, or join a friend's drive with their invite link, from any of your accounts.
                </EmptyState>
              )}
            </Section>
            <Section id="all-recent" title="Recent" count={data.recent.length}>
              {data.recent.length ? (
                <ul className="dv-all__rows">
                  {data.recent.slice(0, 12).map((f) => (
                    <Row key={f.id} item={f} accounts={accounts} date={f.openedAt} driveName={names.get(f.driveId)} />
                  ))}
                </ul>
              ) : (
                <EmptyState art="clock" size="s" title="Nothing opened yet">
                  Files any of your accounts downloads show up here, newest first.
                </EmptyState>
              )}
            </Section>
            <Section id="all-starred" title="Starred" count={data.starred.length}>
              {data.starred.length ? (
                <ul className="dv-all__rows">
                  {data.starred.map((it) => (
                    <Row
                      key={`${it.kind}:${it.id}`}
                      item={it}
                      accounts={accounts}
                      date={it.kind === "file" ? it.addedAt : it.createdAt}
                      driveName={names.get(it.driveId)}
                    />
                  ))}
                </ul>
              ) : (
                <EmptyState art="star" size="s" title="Nothing starred yet">
                  Star files and folders in any account (select them and press S): they wait here, from every account.
                </EmptyState>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}
