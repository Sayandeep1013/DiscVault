# DiscVault brand files

The mark is a disc cut into eight pieces, with one piece lifting off and breaking into pixels: every file in DiscVault is cut into 9 MB pieces and kept in your own Discord server. The lifted piece is an ordered dither, the same texture as the first screen's picture (`<DitherArt>`), so the logo carries the look's one signature. All files here, and the icon copies in the apps, are generated from one geometry (`src/brand/disc.ts`) by `pnpm --filter @discvault/ui brand`. Don't edit them by hand; change the geometry and run it again (CI checks the SVGs with `brand:check`).

There are two drawings:

- **The standard mark** (20 px and up): seven solid pieces, and the lifted one as square dots on the 32-unit grid, solid at the hole and thinning out past the rim. The grid lands on whole pixels at 32, 64, 128 and 256 px.
- **The pixel mark** (16 px: favicons, the tray, the smallest .ico entry): drawn cell by cell on a 16 x 16 grid so every cut is a whole row, column or diagonal of pixels; the lifted piece is a checkerboard moved one pixel up and right.

## Files

| File | Use |
|---|---|
| `mark-colour.svg` | The default: ink on paper (`#FCFCFB`) and light surfaces |
| `mark-reverse.svg` | Off-white, on ink, vault black and dark surfaces |
| `mark-ink.svg` | The same as `mark-colour.svg` (kept for old links and print) |
| `mark-mono.svg` | One colour (`currentColor`). Single-colour contexts: engraving, stamps |
| `mark-small.svg`, `mark-small-reverse.svg` | The pixel mark for 16 px, ink and off-white (`shape-rendering: crispEdges`) |
| `app-icon.svg` | The app icon: an ink rounded tile with the off-white mark. 20 px and up |
| `app-icon-small.svg`, `favicon.svg` | The app icon at 16 px: the pixel mark on the tile |
| `discvault.ico` | Windows icon, 16, 20, 24, 32, 40, 48, 64, 96, 128 and 256 px (PNG-compressed entries) |
| `favicon.ico`, `favicon-16.png`, `favicon-32.png` | Browsers that don't take SVG favicons |
| `apple-touch-icon.png` | 180 px, square, no transparency (iOS rounds the corners itself) |
| `icon-192.png`, `icon-512.png`, `site.webmanifest` | Web app manifest |
| `png/` | The app icon and the colour mark at fixed sizes, for stores, docs and installers |

The script also writes the copies the apps build from: `apps/web/src/app/icon.svg`, `favicon.ico` and `apple-icon.png` (the website), `apps/desktop/crates/shell/icons/icon.ico` (the desktop app's exe, window and tray icon) and `apps/desktop/crates/app/assets/icon/` (`discvault.ico`, `discvault.png`, `window-64.rgba`: the classic 0.1 app).

### Website `<head>`

```html
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
```

## Clear space and size

- **Clear space:** keep at least **¼ of the mark's width** empty on every side (8 px around a 32 px mark). The lifted piece's dots already reach toward the top right; don't let text or edges crowd them.
- **Smallest size:** 16 px. At 16 px use the `-small` files (the `<DiscMark>` component switches to the pixel mark by itself at 16 px and under).
- **Lockup:** the mark, a gap of about ½ of its width, then "DiscVault" in Geist 500 at -0.03em, the type about ¾ of the mark's height (the rail and the site bar use a 20 px mark with 14.5 px type). The wordmark is set in type, not outlined. Geist is bundled with `@discvault/ui` (SIL OFL 1.1).

## Colours

The Pieces look is monochrome. Hue is kept for one thing: warnings, Delete and offline (the warm colour in `tokens.css`), never the mark. The lifted piece is the same colour as the rest: it reads lighter because it is dithered, not because it is grey.

| | Hex | Use |
|---|---|---|
| Ink | `#0A0A0A` | The mark, the app-icon tile, text and primary buttons on light |
| Off-white | `#F2F2EE` | The reverse mark, the mark on the app icon, text on dark |
| Paper | `#FCFCFB` | Light page |
| Vault black | `#000000` | Dark page |

## Don't

- Don't rotate the mark: the lifted piece sits at one o'clock.
- Don't change the number of pieces or lift more than one. Don't give the mark a hue or a grey: the lifted piece is the same ink, dithered.
- Don't put the light mark on ink or black; use the reverse one.
- Don't add outlines, shadows or gradients, don't smooth the dots into a blur, and don't stretch it.
- Don't use Discord's blurple, round server icons or Discord's logo near it. DiscVault uses Discord; it isn't Discord.
