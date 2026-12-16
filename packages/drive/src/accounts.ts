import type { AllAccountsListing, Drive, DriveFile, DriveItem, FromAccount, SignedInAccount, UserId } from "./types";

/** One signed-in account's catalogue, as its own calls return it. */
export interface AccountCatalogue {
  account: SignedInAccount;
  drives: Drive[];
  recent: DriveFile[];
  starred: DriveItem[];
}

const driveRank = (d: Drive) => (d.role === "owner" ? 2 : d.canUpload ? 1 : 0);
const itemRank = (it: DriveItem) => (it.canEdit ? 1 : 0);
/** "Other files" is each account's own, never one drive shared between them. */
const driveKey = (d: Drive, account: UserId) => (d.id === "other" ? `other@${account}` : d.id);
const itemKey = (it: DriveItem) => `${it.kind}:${it.id}`;

function addVia<T>(cur: FromAccount<T>, account: UserId): UserId[] {
  return cur.viaAccounts.includes(account) ? cur.viaAccounts : [...cur.viaAccounts, account];
}

/**
 * The All accounts listing from each account's catalogue (ARCHITECTURE §7): a drive or an item that
 * two of your accounts can see is listed once, through the account with the most rights, and
 * `viaAccounts` names them all. Recent is newest first. Every backend that has several accounts
 * can build allAccounts() with this.
 */
export function mergeAccounts(parts: readonly AccountCatalogue[]): AllAccountsListing {
  const drives = new Map<string, FromAccount<Drive>>();
  const starred = new Map<string, FromAccount<DriveItem>>();
  const recent = new Map<string, FromAccount<DriveFile>>();
  for (const { account, drives: ds, recent: rs, starred: ss } of parts) {
    const me = account.id;
    for (const d of ds) {
      const k = driveKey(d, me);
      const cur = drives.get(k);
      if (!cur) drives.set(k, { ...d, account: me, viaAccounts: [me] });
      else if (driveRank(d) > driveRank(cur)) drives.set(k, { ...d, account: me, viaAccounts: addVia(cur, me) });
      else drives.set(k, { ...cur, viaAccounts: addVia(cur, me) });
    }
    for (const it of ss) {
      const k = itemKey(it);
      const cur = starred.get(k);
      if (!cur) starred.set(k, { ...it, account: me, viaAccounts: [me] } as FromAccount<DriveItem>);
      else if (itemRank(it) > itemRank(cur)) starred.set(k, { ...it, account: me, viaAccounts: addVia(cur, me) } as FromAccount<DriveItem>);
      else starred.set(k, { ...cur, viaAccounts: addVia(cur, me) });
    }
    for (const f of rs) {
      const cur = recent.get(f.id);
      if (!cur) recent.set(f.id, { ...f, account: me, viaAccounts: [me] });
      else if ((f.openedAt ?? "") > (cur.openedAt ?? "")) recent.set(f.id, { ...f, account: me, viaAccounts: addVia(cur, me) });
      else recent.set(f.id, { ...cur, viaAccounts: addVia(cur, me) });
    }
  }
  return {
    accounts: parts.map((p) => p.account),
    drives: [...drives.values()],
    recent: [...recent.values()].sort((a, b) => (b.openedAt ?? "").localeCompare(a.openedAt ?? "") || a.id.localeCompare(b.id)),
    starred: [...starred.values()],
  };
}
