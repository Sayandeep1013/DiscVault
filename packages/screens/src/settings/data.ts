import { type AppSettings, type ChannelSetup, DriveError, type UpdateStatus } from "@discvault/drive";
import { useCallback, useMemo } from "react";
import { useAccounts, useDrive } from "../app/context";
import { useResource } from "../app/store";
import type { SettingsEnv } from "./registry";

const nothing = () => Promise.reject(new DriveError("This app has no such setting", 400));

/** The app's own settings (desktop). `data` stays undefined on a backend without them. */
export function useAppSettings() {
  const { backend, store } = useDrive();
  const res = useResource<AppSettings>(store, backend.settings ? "app-settings" : null, () => backend.settings?.() ?? nothing());
  /** Shows the change at once; puts it back and says why if the backend refuses. */
  const change = useCallback(
    async (patch: Partial<AppSettings>): Promise<string | null> => {
      if (!backend.setSettings) return "This app has no such setting";
      const before = store.get<AppSettings>("app-settings")?.data;
      store.set<AppSettings>("app-settings", (cur) => (cur ? { ...cur, ...patch } : cur));
      try {
        const next = await backend.setSettings(patch);
        store.set<AppSettings>("app-settings", () => next);
        return null;
      } catch (err) {
        store.set<AppSettings>("app-settings", () => before);
        return err instanceof Error ? err.message : String(err);
      }
    },
    [backend, store]
  );
  return { ...res, change };
}

/** The installed version and the update in progress; "update" events keep it current (DriveApp). */
export function useUpdates() {
  const { backend, store } = useDrive();
  return useResource<UpdateStatus>(store, backend.updates ? "updates" : null, () => backend.updates?.() ?? nothing());
}

/** Your vault channel and bot servers. */
export function useChannels() {
  const { backend, store } = useDrive();
  return useResource<ChannelSetup>(store, backend.channels ? "channels" : null, () => backend.channels?.() ?? nothing());
}

/** What decides which settings show, for Settings and for Ctrl+K. */
export function useSettingsEnv(): SettingsEnv {
  const { backend, links } = useDrive();
  const { many } = useAccounts();
  const app = useAppSettings().data;
  return useMemo(
    () => ({
      caps: backend.capabilities,
      has: {
        channels: !!backend.channels,
        renameDrive: !!backend.renameDrive,
        addAccount: !!backend.addAccount,
        switchAccount: !!backend.switchAccount,
        updates: !!backend.updates,
        pickDownloadFolder: !!backend.pickDownloadFolder,
      },
      app,
      many,
      codes: !!links.codes,
    }),
    [backend, links.codes, app, many]
  );
}
