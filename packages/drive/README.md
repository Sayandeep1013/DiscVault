# @discvault/drive

The one door from DiscVault's screens to data (`docs/redesign/ARCHITECTURE.md` §1.3). No React, no Next, no Tauri.

| File | What |
|---|---|
| `src/backend.ts` | `DriveBackend`: drives, folders, lists (folder, Starred, Recent, Trash), search, create/rename/move/star/trash/restore/delete for good, members and invites, folder-upload plans, uploads, downloads, transfer and connection events. `Capabilities` says what a platform can do. |
| `src/types.ts` | The DTOs the screens see (`Drive`, `DriveFile`, `DriveFolder` with `stats`, `Transfer`, `DriveEvent`, `DriveError`…). camelCase, as the Rust engine's serde output will be. |
| `src/api.ts` | The server's JSON, exactly as `apps/web/src/app/api/v2/*` sends it. Only `WebBackend` and the tests read it. |
| `src/web/` | `WebBackend`: fetch with the session cookie against `/api/v2/*`; uploads in the tab (9 MB pieces to `/api/upload/chunk`, then `/api/upload/finalize` with the folder); downloads through `/api/download/:id`. Says "Connecting…" while the server wakes. |
| `src/fake/` | `FakeBackend` (in memory, with latency, a waking server, simulated uploads and `failNext` for tests) over `FakeStore` (the server's rules), and the seeded fixture: Sayan's vault with The Series / Book 1-5 / Session 1-8 / Act 1-8 (320 files), photos, backups and a 41 GB film, plus Film Night and Family photos shared with him. `fixture: "empty"` is the first run. |
| `src/paths.ts`, `src/stats.ts` | Folder paths, a tree index, and per-folder totals. |
| `src/generated/` | Reserved for types generated from the desktop engine (see its README). |

```ts
import { FakeBackend, WebBackend } from "@discvault/drive";
const backend = typeof window !== "undefined" && useRealServer ? new WebBackend() : new FakeBackend({ latencyMs: 150 });
```

## Tests

`test/contract.ts` is one suite every backend must pass. It runs against `FakeBackend` and against `WebBackend` with `test/mock-api.ts`, a stateful stand-in for the HTTP API that answers with the real routes' JSON and status codes. The desktop's `TauriBackend` will run it too.

```
pnpm --filter @discvault/drive test        # Vitest, two workers at most
pnpm --filter @discvault/drive typecheck
```

CI runs both (`.github/workflows/ci.yml`, job `drive`).
