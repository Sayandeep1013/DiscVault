# Generated types (reserved)

This folder is for TypeScript types **generated from the desktop engine's Rust DTOs** (ARCHITECTURE §2.3, step T1.3): `crates/engine` will derive them (ts-rs or specta) with `#[serde(rename_all = "camelCase")]`, and a CI step checks they are up to date.

Until then it holds only `index.ts`, which exports nothing. Don't edit generated files by hand.

When the engine's types arrive:
1. Write them to `engine.ts` here (one file, generated).
2. Export them from `index.ts`.
3. Add a type-level test in `test/` that the engine's `DriveFile`, `DriveFolder`, `Drive`, `Transfer`… are assignable to the hand-written ones in `src/types.ts`, so the screens keep one shape for every backend.
