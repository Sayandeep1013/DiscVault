# @discvault/ui

DiscVault's design system: the "Pieces" direction with Drive's habits and Explorer's keyboard layer (redesign decision R-D2, `docs/redesign/PLAN.md`). Tokens, icons, the brand mark and accessible React 19 components, shared by the website (`apps/web`, Next 15) and the coming desktop app (Vite + Tauri).

Client-only React: no `next/*`, no `fetch`, no `@tauri-apps/*`. Every module starts with `"use client"`.

## Use it

```jsonc
// package.json of the app
"dependencies": { "@discvault/ui": "workspace:*" }
```

```tsx
// once, at the root of the app (Next: app/layout.tsx; Vite: main.tsx)
import "@discvault/ui/styles.css";

import { Button, DvRoot, FileList, ToastProvider } from "@discvault/ui";

<DvRoot theme="system">            {/* optional: font, colours, theme and the overlay layer */}
  <ToastProvider>
    <Button variant="primary" icon="upload" keys="Ctrl+U">Upload</Button>
  </ToastProvider>
</DvRoot>
```

- **Next.js** compiles the package from source: add `transpilePackages: ["@discvault/ui"]` to `next.config.ts`. Import `styles.css` in `app/layout.tsx` (global CSS from a package is allowed there).
- **Vite** needs nothing extra. Vite warns once per module about `"use client"`; silence it with `build.rollupOptions.onwarn` (see `gallery/vite.config.ts`).
- **Theme:** `data-theme="light" | "dark" | "system"` on `<html>` or any wrapper (or `<DvRoot theme>`). `data-density="compact"` and `data-motion="reduce"` work the same way. `prefers-reduced-motion` is always respected.
- **Tokens in code:** `import { vars, palette } from "@discvault/ui/tokens"` (`vars.color.accent` is `"var(--dv-accent)"`; `palette` has raw hex values, e.g. for a native window's background).
- **Tailwind (optional):** `presets: [require("@discvault/ui/tailwind-preset")]` gives `bg-dv-surface`, `text-dv-text-2`, `rounded-dv-m`… mapped to the same variables. Nothing in the package needs Tailwind.
- **Brand files:** `@discvault/ui/brand/mark-colour.svg`, `discvault.ico`… see `assets/brand/README.md`.

## Styling: plain CSS + CSS variables (and why)

Every value is a CSS custom property (`--dv-accent`, `--dv-s4`, `--dv-dur-menu`…) in `src/tokens/tokens.css`, set for light and dark. Components are styled by one plain stylesheet with `dv-`-prefixed class names, imported once.

Why not the alternatives:
- **Tailwind classes in the components** would force Tailwind (and a content glob into `node_modules`) on every consumer, and tie a future Tailwind 4 upgrade in one app to the other.
- **CSS Modules** work in both Next and Vite, but generated class names can't be targeted by the apps, overridden in a test, or read in a screenshot diff, and Vitest would need CSS-module handling. They also add a build-time dependency to a package we want to consume straight from source.
- **CSS-in-JS** adds a runtime and server-rendering setup in Next.

Plain CSS works the same in Next, Vite, Vitest (styles aren't needed for behaviour tests) and a static HTML build. Themes switch at runtime with one attribute and no re-render. The selectors are single classes, so they beat element resets such as Tailwind's preflight, and an app can still override any of them with one later rule. There are no cascade layers on purpose: unlayered resets would otherwise win over every component style.

Look: the "Pieces" restyle (direction "archive", picked in R-D9): monochrome, flat, small radii, 160 ms motion. Light is the true inverse of dark (paper `#FCFCFB` and ink `#0A0A0A`; vault black `#000` and off-white `#F2F2EE`). The one warm hue (`--dv-warm`) is for Delete, offline and warnings only. The signature is the reel: `PiecesStrip` draws every 9 MB piece as a frame.

Fonts: **Geist** for words (weights 400 and 500; 600 only marks a search match) and **Geist Mono** for measurements (sizes, piece counts, IDs, key caps). Both are SIL OFL 1.1 (Vercel; `src/fonts/OFL-Geist.txt`) and bundled as variable woff2 files (`src/fonts/`), so the website, the desktop app and CI screenshots set the same type. `.dv-num` sets a number in Geist Mono; `.dv-title` sets a heading in Geist 500 with tight tracking.

## Components

| Group | Components |
|---|---|
| Base | `DvRoot`, `Icon` (76 icons, `iconNames`), `Kbd`, `KeyHint`, `Spinner`, `DiscMark` |
| Actions | `Button` (primary, secondary, quiet, danger; icon; key hint; busy; disabled with a reason), `IconButton` (tooltip, toggle, badge) |
| Overlays | `Tooltip`, `MenuButton`, `ContextMenu`, `MenuPopup`, `MenuList` (key hints, disabled-with-why, checkable items), `Dialog` (focus trap and focus return), `ToastProvider` + `useToast` |
| Inputs | `Switch`, `Checkbox` (mixed), `SegmentedControl`, `Stepper`, `TextField`, `SearchField`, `SearchTrigger` |
| Navigation | `Breadcrumbs` (folding, Alt+D location editing), `Tree` (keyboard, lazy children) |
| Files | `FileList` (virtualised; checkboxes; Shift/Ctrl selection; sort headers; context menu), `FileGrid`, `SelectionBar` |
| Pieces | `PiecesStrip` (ticks, blocks, map; done/pending/failed), `ProgressBar` (fills by pieces) |
| Feedback | `Skeleton`, `SkeletonRows`, `EmptyState`, `StatusPill` |
| People | `Avatar`, `AvatarStack`, `Badge` |

Keyboard, everywhere: arrows, Home/End and type-ahead in menus and the tree; one tab stop per list (the active row is `aria-activedescendant`); Enter opens, F2 renames, Del deletes, Space toggles, Ctrl+A selects all, Esc clears, Shift+F10 or the Menu key opens the context menu; Alt+D edits the location. Shortcuts appear in menus and tooltips and as `aria-keyshortcuts`.

## Develop

Light on purpose (see `docs/redesign/ARCHITECTURE.md` §6.4): CI does the heavy lifting.

| Script | What |
|---|---|
| `pnpm --filter @discvault/ui test` | Vitest + Testing Library + axe (two workers at most) |
| `pnpm --filter @discvault/ui typecheck` | `tsc --noEmit` |
| `pnpm --filter @discvault/ui build` | Compiles `src` to `dist/` (proves it builds on its own) |
| `pnpm --filter @discvault/ui build:gallery` | The gallery as one self-contained HTML file in `dist-gallery/` |
| `pnpm --filter @discvault/ui gallery` | The gallery on a Vite dev server |
| `pnpm --filter @discvault/ui brand` | Regenerates `assets/brand` (SVG, PNG, ICO) |

CI (`.github/workflows/ci.yml`, job `ui`) runs all of these, takes headless screenshots of the gallery, and uploads the gallery (`ui-gallery`), the screenshots (`ui-gallery-screens`) and the brand files (`ui-brand`) as artifacts.
