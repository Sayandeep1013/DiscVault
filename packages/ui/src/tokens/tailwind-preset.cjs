// Optional Tailwind 3 preset: maps DiscVault tokens to Tailwind names (bg-dv-surface, text-dv-text-2,
// rounded-dv-m, shadow-dv-3, font-dv-display...). Nothing in @discvault/ui needs Tailwind; this only
// helps apps that already use it. The values are the CSS variables, so themes switch at runtime.
//   tailwind.config: presets: [require("@discvault/ui/tailwind-preset")]

const c = (n) => `var(--dv-${n})`;
const names = [
  "bg", "surface", "raised", "hover", "press", "track", "line", "line-2", "line-3",
  "text", "text-2", "text-3", "accent", "accent-hover", "accent-press", "on-accent", "accent-soft",
  "accent-ink", "piece", "piece-ink", "sel", "ok", "ok-soft", "warn", "warn-soft", "danger",
  "danger-soft", "focus", "ultramarine", "ink", "marigold", "rail", "folder",
];

/** @type {import('tailwindcss').Config} */
const preset = {
  theme: {
    extend: {
      colors: { dv: Object.fromEntries(names.map((n) => [n, c(n)])) },
      fontFamily: {
        dv: [c("font")],
        "dv-display": [c("font-display")],
        "dv-display-condensed": [c("font-display-condensed")],
      },
      spacing: { "dv-1": c("s1"), "dv-2": c("s2"), "dv-3": c("s3"), "dv-4": c("s4"), "dv-5": c("s5"), "dv-6": c("s6"), "dv-7": c("s7") },
      borderRadius: { "dv-s": c("r-s"), "dv-m": c("r-m"), "dv-l": c("r-l"), "dv-xl": c("r-xl"), "dv-2xl": c("r-2xl") },
      boxShadow: { "dv-1": c("sh-1"), "dv-2": c("sh-2"), "dv-3": c("sh-3") },
      transitionTimingFunction: { dv: c("ease") },
      transitionDuration: { "dv-fast": c("dur-fast"), dv: c("dur") },
    },
  },
};

module.exports = preset;
