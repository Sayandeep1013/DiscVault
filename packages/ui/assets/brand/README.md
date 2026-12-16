# DiscVault brand files

The mark is a disc cut into eight pieces, with one piece lifted out: every file in DiscVault is cut into 9 MB pieces and kept in your own Discord server. All files here are generated from one geometry (`src/brand/disc.ts`) by `pnpm --filter @discvault/ui brand`. Don't edit them by hand; change the geometry and run it again (CI checks the SVGs with `brand:check`).

## Files

| File | Use |
|---|---|
| `mark-colour.svg` | The default: ink pieces, the lifted piece in light grey. On paper (`#FCFCFB`) and light surfaces |
| `mark-reverse.svg` | Off-white pieces, the lifted piece in dark grey. On ink, vault black and dark surfaces |
| `mark-ink.svg` | The same as `mark-colour.svg` (kept for old links and print) |
| `mark-mono.svg` | One colour (`currentColor`). Single-colour contexts: engraving, stamps, tray icons |
| `mark-small.svg`, `mark-small-reverse.svg` | Tuned for 16–20 px: a smaller hole, wider cuts and a bigger lift, so the cuts still read |
| `app-icon.svg` | The app icon: an ink rounded tile with the reverse mark. 32 px and up |
| `app-icon-small.svg`, `favicon.svg` | The app icon for 16–24 px (small geometry, bigger mark in the tile) |
| `discvault.ico` | Windows icon, 16, 20, 24, 32, 40, 48, 64, 96, 128 and 256 px (PNG-compressed entries) |
| `favicon.ico`, `favicon-16.png`, `favicon-32.png` | Browsers that don't take SVG favicons |
| `apple-touch-icon.png` | 180 px, square, no transparency (iOS rounds the corners itself) |
| `icon-192.png`, `icon-512.png`, `site.webmanifest` | Web app manifest |
| `png/` | The app icon and the colour mark at fixed sizes, for stores, docs and installers |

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
- **Lockup:** the mark, a gap of about ½ of its width, then "DiscVault" in Geist 500 at -0.03em, the type about ¾ of the mark's height (the rail and the site bar use a 20 px mark with 14.5 px type). The wordmark is set in type, not outlined. Geist is bundled with `@discvault/ui` (SIL OFL 1.1).

## Colours

| | Hex | Use |
|---|---|---|
The Pieces look is monochrome. Hue is kept for one thing: warnings, Delete and offline (the warm colour in `tokens.css`), never the mark.

| | Hex | Use |
|---|---|---|
| Ink | `#0A0A0A` | The mark, the app-icon tile, text and primary buttons on light |
| Off-white | `#F2F2EE` | The reverse mark, text on dark |
| Lifted, on light | `#A0A09E` | The lifted piece of the light marks (ink at 38%) |
| Lifted, on dark | `#62625F` | The lifted piece of the reverse marks and the app icon (off-white at 38%) |
| Paper | `#FCFCFB` | Light page |
| Vault black | `#000000` | Dark page |

## Don't

- Don't rotate the mark: the lifted piece sits at one o'clock.
- Don't change the number of pieces or lift more than one. Don't give the mark a hue: the lifted piece is the same ink, lighter.
- Don't put the light mark on ink or black; use the reverse one.
- Don't add outlines, shadows or gradients, and don't stretch it.
- Don't use Discord's blurple, round server icons or Discord's logo near it. DiscVault uses Discord; it isn't Discord.
