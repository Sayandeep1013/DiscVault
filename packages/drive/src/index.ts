/**
 * @discvault/drive: the DriveBackend interface (ARCHITECTURE §1.3), the DTOs the screens see,
 * and two backends: WebBackend (fetch against /api/v2/*) and FakeBackend (in memory).
 * No React, no Next, no Tauri.
 */
export type * from "./types";
export { DriveError, refOf, TRASH_DAYS } from "./types";
export type { Capabilities, DriveBackend } from "./backend";
export * from "./paths";
export { type AccountCatalogue, mergeAccounts } from "./accounts";
export { driveStats, statsByPath, withStats, withTrashStats } from "./stats";
export type * as Api from "./api";
export { WebBackend, type WebBackendOptions } from "./web/WebBackend";
export { OTHER_DRIVE, WEBHOOK_UPLOAD_LIMIT } from "./web/convert";
export { PIECE_SIZE } from "./web/upload";
export { DESKTOP_SETTINGS, FakeBackend, type FakeBackendOptions } from "./fake/FakeBackend";
export { fakeContent } from "./fake/fixture";
export { DRIVE_IDS, FIXTURE_NOW, FIXTURE_USERS, emptyFixture, seriesFixture, type Fixture, type OtherAccount } from "./fake/fixture";
