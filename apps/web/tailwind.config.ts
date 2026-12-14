import type { Config } from "tailwindcss";

// Cyanotype blueprint: chalk-white linework on Prussian-blue paper.
// Token names are kept from the earlier theme so every page picks up the new look.
const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        blueprint: {
          bg: "#17448C", // paper
          navy: "#133B7A", // title strip, deeper paper
          panel: "#1A4A95",
          border: "#7E9CD3", // faint construction line
          borderHover: "#F2F6FF",
          cyan: "#F2F6FF", // main linework (chalk white)
          cyanDim: "#DCE6F8",
          cyanFaint: "#4C74B8",
          text: "#F2F6FF",
          muted: "#AFC3E8", // pencil notes
          accent: "#FFFFFF",
        },
        // Marker colours readable on blue paper
        red: { 300: "#FFC4BA", 400: "#FF8A7A", 500: "#FF8A7A", 600: "#FF8A7A", 900: "#FF8A7A", 950: "#2C3E86" },
        yellow: { 300: "#FFE3A8", 400: "#FFD27A", 500: "#FFD27A", 800: "#FFD27A", 950: "#25478C" },
        green: { 400: "#A8F0C8", 500: "#A8F0C8", 950: "#1B4D8A" },
      },
      fontFamily: {
        sans: ["var(--font-body)", "system-ui", "sans-serif"],
        draft: ["var(--font-draft)", "var(--font-body)", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
    },
  },
  plugins: [],
};

export default config;
