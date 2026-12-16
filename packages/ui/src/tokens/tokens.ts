/**
 * The design tokens for TypeScript: `vars` gives the CSS variable for each token (use in inline styles),
 * `palette` the raw theme colours (for places CSS can't reach, such as a native window's background
 * colour or the browser's theme-color). Source of truth: tokens.css.
 */

export const palette = {
  /** Fixed: ink and paper, the same in both themes. */
  ink: "#0A0A0A",
  paper: "#FCFCFB",
  black: "#000000",
  white: "#FFFFFF",
  light: {
    bg: "#FCFCFB",
    rail: "#F3F3F1",
    surface: "#F6F6F4",
    raised: "#FFFFFF",
    hover: "#EFEFEC",
    text: "#0A0A0A",
    text2: "#4F4F4A",
    text3: "#63635E",
    line: "rgba(0, 0, 0, 0.08)",
    accent: "#0A0A0A",
    onAccent: "#F2F2EE",
    frame: "#8D8D88",
    warm: "#AB430D",
  },
  dark: {
    bg: "#000000",
    rail: "#0A0A0A",
    surface: "#0F0F0F",
    raised: "#141414",
    hover: "#1A1A1A",
    text: "#F2F2EE",
    text2: "#B4B4AF",
    text3: "#8C8C87",
    line: "rgba(255, 255, 255, 0.08)",
    accent: "#EDEDED",
    onAccent: "#000000",
    frame: "#63635F",
    warm: "#F0884A",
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
    frame: v("frame"),
    frameOn: v("frame-on"),
    piece: v("piece"),
    pieceInk: v("piece-ink"),
    sel: v("sel"),
    warm: v("warm"),
    warmSoft: v("warm-soft"),
    ok: v("ok"),
    okSoft: v("ok-soft"),
    warn: v("warn"),
    warnSoft: v("warn-soft"),
    danger: v("danger"),
    dangerSoft: v("danger-soft"),
    focus: v("focus"),
    rail: v("rail"),
    /** @deprecated The look has no hue; these resolve to ink. */
    ultramarine: v("ultramarine"),
    ink: v("ink"),
    /** @deprecated The look has no hue; these resolve to ink. */
    marigold: v("marigold"),
  },
  font: {
    body: v("font"),
    mono: v("font-mono"),
    /** @deprecated One face for words now: the same as `body`. */
    display: v("font-display"),
    /** @deprecated One face for words now: the same as `body`. */
    displayCondensed: v("font-display-condensed"),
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
    display: v("fs-display"),
  },
  space: { 1: v("s1"), 2: v("s2"), 3: v("s3"), 4: v("s4"), 5: v("s5"), 6: v("s6"), 7: v("s7"), gutter: v("gutter") },
  radius: { xs: v("r-xs"), s: v("r-s"), m: v("r-m"), l: v("r-l"), xl: v("r-xl"), "2xl": v("r-2xl"), full: v("r-full") },
  shadow: { 1: v("sh-1"), 2: v("sh-2"), 3: v("sh-3"), palette: v("sh-palette") },
  motion: {
    ease: v("ease"),
    easeOut: v("ease-out"),
    easeIn: v("ease-in"),
    easeInOut: v("ease-in-out"),
    fast: v("dur-fast"),
    base: v("dur"),
    select: v("dur-select"),
    swap: v("dur-swap"),
    menu: v("dur-menu"),
    menuOut: v("dur-menu-out"),
    dialog: v("dur-dialog"),
    dialogOut: v("dur-dialog-out"),
    panel: v("dur-panel"),
    panelOut: v("dur-panel-out"),
    toast: v("dur-toast"),
    toastOut: v("dur-toast-out"),
    tree: v("dur-tree"),
    progress: v("dur-progress"),
    enter: v("dur-enter"),
    slow: v("dur-slow"),
  },
} as const;

/** Raw spacing scale in px: 4 / 8 / 12 / 16 / 24 / 32 / 48. */
export const spaceScale = [4, 8, 12, 16, 24, 32, 48] as const;
/** Motion durations in ms (before reduced motion). */
export const durations = {
  fast: 160,
  base: 160,
  select: 120,
  swap: 120,
  menu: 160,
  menuOut: 120,
  dialog: 200,
  dialogOut: 140,
  panel: 200,
  panelOut: 140,
  toast: 220,
  toastOut: 160,
  tree: 160,
  progress: 160,
  enter: 280,
  slow: 200,
  spin: 600,
  shimmer: 1600,
  breathe: 900,
  /** A first load shows nothing for this long, so fast loads never flash a skeleton. */
  skeletonDelay: 150,
} as const;
/** Easing curves, as CSS values (for the Web Animations API). */
export const easings = {
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  out: "cubic-bezier(0.16, 1, 0.3, 1)",
  in: "cubic-bezier(0.4, 0, 1, 1)",
} as const;
