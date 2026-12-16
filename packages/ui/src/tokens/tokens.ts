/**
 * The design tokens for TypeScript: `vars` gives the CSS variable for each token (use in inline styles),
 * `palette` the raw brand and theme colours (for places CSS can't reach, such as a native window's
 * background colour). Source of truth: tokens.css.
 */

export const palette = {
  ultramarine: "#2B2BC4",
  ultramarineDeep: "#2020A0",
  ink: "#14123B",
  marigold: "#FFB627",
  white: "#FFFFFF",
  light: {
    bg: "#F5F5FA",
    surface: "#FFFFFF",
    text: "#14123B",
    text2: "#5F5E85",
    line: "#E6E5F0",
    accent: "#2B2BC4",
    ok: "#11855A",
    warn: "#B35C00",
    danger: "#D3344A",
  },
  dark: {
    bg: "#0F0E28",
    surface: "#16153A",
    raised: "#1D1B48",
    text: "#EEEDFF",
    text2: "#A9A7D6",
    line: "#24224D",
    accent: "#6B6BFF",
    ok: "#43D19B",
    warn: "#FFB44D",
    danger: "#FF7389",
  },
} as const;

const v = (name: string) => `var(--dv-${name})` as const;

export const vars = {
  color: {
    bg: v("bg"),
    surface: v("surface"),
    raised: v("raised"),
    hover: v("hover"),
    press: v("press"),
    track: v("track"),
    line: v("line"),
    line2: v("line-2"),
    line3: v("line-3"),
    text: v("text"),
    text2: v("text-2"),
    text3: v("text-3"),
    accent: v("accent"),
    accentHover: v("accent-hover"),
    accentPress: v("accent-press"),
    onAccent: v("on-accent"),
    accentSoft: v("accent-soft"),
    accentInk: v("accent-ink"),
    piece: v("piece"),
    pieceInk: v("piece-ink"),
    sel: v("sel"),
    ok: v("ok"),
    okSoft: v("ok-soft"),
    warn: v("warn"),
    warnSoft: v("warn-soft"),
    danger: v("danger"),
    dangerSoft: v("danger-soft"),
    focus: v("focus"),
    ultramarine: v("ultramarine"),
    ink: v("ink"),
    marigold: v("marigold"),
    rail: v("rail"),
  },
  font: {
    body: v("font"),
    display: v("font-display"),
    displayCondensed: v("font-display-condensed"),
    mono: v("font-mono"),
  },
  fontSize: {
    xs: v("fs-xs"),
    s: v("fs-s"),
    sm: v("fs-sm"),
    base: v("fs"),
    m: v("fs-m"),
    l: v("fs-l"),
    xl: v("fs-xl"),
    h3: v("fs-h3"),
    h2: v("fs-h2"),
    h1: v("fs-h1"),
    hero: v("fs-hero"),
  },
  space: { 1: v("s1"), 2: v("s2"), 3: v("s3"), 4: v("s4"), 5: v("s5"), 6: v("s6"), 7: v("s7") },
  radius: { xs: v("r-xs"), s: v("r-s"), m: v("r-m"), l: v("r-l"), xl: v("r-xl"), "2xl": v("r-2xl"), full: v("r-full") },
  shadow: { 1: v("sh-1"), 2: v("sh-2"), 3: v("sh-3") },
  motion: {
    ease: v("ease"),
    easeInOut: v("ease-in-out"),
    fast: v("dur-fast"),
    base: v("dur"),
    menu: v("dur-menu"),
    dialog: v("dur-dialog"),
    toast: v("dur-toast"),
    tree: v("dur-tree"),
    progress: v("dur-progress"),
    slow: v("dur-slow"),
  },
} as const;

/** Raw spacing scale in px: 4 / 8 / 12 / 16 / 24 / 32 / 48. */
export const spaceScale = [4, 8, 12, 16, 24, 32, 48] as const;
/** Motion durations in ms (before reduced motion). */
export const durations = { fast: 90, base: 150, menu: 140, dialog: 200, toast: 220, tree: 220, progress: 500, slow: 320 } as const;
