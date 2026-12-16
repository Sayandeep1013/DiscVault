# DiscVault brand files

The mark is a disc cut into eight pieces, with one piece lifted out: every file in DiscVault is cut into 9 MB pieces and kept in your own Discord server. All files here are generated from one geometry (`src/brand/disc.ts`) by `pnpm --filter @discvault/ui brand`. Don't edit them by hand; change the geometry and run it again (CI checks the SVGs with `brand:check`).

## Files

| File | Use |
|---|---|
| `mark-colour.svg` | The default: ultramarine pieces, marigold lifted piece. On white, paper (`#F5F5FA`) and light surfaces |
| `mark-reverse.svg` | White pieces, marigold lifted piece. On ultramarine (the rail), ink and dark surfaces |
| `mark-ink.svg` | Ink pieces, marigold lifted piece. Print, or where ultramarine would clash |
| `mark-mono.svg` | One colour (`currentColor`). Single-colour contexts: engraving, stamps, tray icons |
| `mark-small.svg`, `mark-small-reverse.svg` | Tuned for 16–20 px: a smaller hole, wider cuts and a bigger lift, so the cuts still read |
| `app-icon.svg` | The app icon: an ultramarine rounded tile with the reverse mark. 32 px and up |
| `app-icon-small.svg`, `favicon.svg` | The app icon for 16–24 px (small geometry, bigger mark in the tile) |
| `discvault.ico` | Windows icon, 16, 20, 24, 32, 40, 48, 64, 96, 128 and 256 px (PNG-compressed entries) |
| `favicon.ico`, `favicon-16.png`, `favicon-32.png` | Browsers that don't take SVG favicons |
| `apple-touch-icon.png` | 180 px, square, no transparency (iOS rounds the corners itself) |
| `icon-192.png`, `icon-512.png`, `site.webmanifest` | Web app manifest |
| `png/` | The app icon and the colour mark at fixed sizes, for stores, docs and installers |

The current app icons in `apps/` are unchanged; switching them is part of the Tauri work (T1/T2) and the website redesign (W1).

### Website `<head>`

```html
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
```

## Clear space and size

- **Clear space:** keep at least **¼ of the mark's width** empty on every side (8 px around a 32 px mark). The lifted piece already reaches toward the top right; don't let text or edges crowd it.
- **Smallest size:** 16 px. Below 24 px use the `-small` files (the `<DiscMark>` component switches by itself at 20 px and under).
- **Lockup:** the mark, a gap of ⅓ of its width, then "DiscVault" in Bahnschrift SemiCondensed, cap height about half the mark's height (the rail uses a 28 px mark with 19 px type). The wordmark is set in type, not outlined: Bahnschrift is a Windows font and isn't redistributable. Elsewhere the bundled Barlow Condensed stands in.

## Colours

| | Hex | Use |
|---|---|---|
| Ultramarine | `#2B2BC4` | The mark, the rail, primary buttons |
| Marigold | `#FFB627` | The lifted piece, pieces in progress. Never for text on white (use `#7A5200`) |
| Ink | `#14123B` | Text, the selection bar, the mark in print |
| Paper | `#F5F5FA` | Light background |

## Don't

- Don't rotate the mark: the lifted piece sits at one o'clock.
- Don't change the number of pieces, lift more than one, or colour the lifted piece anything but marigold (mono is the only exception).
- Don't put the colour mark on ultramarine or ink; use the reverse one.
- Don't add outlines, shadows or gradients, and don't stretch it.
- Don't use Discord's blurple, round server icons or Discord's logo near it. DiscVault uses Discord; it isn't Discord.
