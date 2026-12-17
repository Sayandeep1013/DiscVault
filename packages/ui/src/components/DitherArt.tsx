"use client";
import { useEffect, useRef } from "react";
import { type DitherOptions, ditherCells } from "../brand/dither";
import { cx } from "../lib/cx";

export interface DitherArtProps extends DitherOptions {
  /** One dot's size in CSS pixels. */
  cell?: number;
  className?: string;
}

/** True for a dark colour: there the dots are ink on a light page, so the tone is lowered a little. */
function isDark(colour: string): boolean {
  const [r = 0, g = 0, b = 0] = (colour.match(/[\d.]+/g) ?? []).map(Number);
  return r + g + b < 384;
}

/**
 * The first screen's dithered picture (sign-in on the website, first run in the app): the disc in
 * pieces, soft-lit, one piece drifting off as pixels. Drawn once on a canvas at load, in the text
 * colour, with every dot on whole device pixels so it stays sharp on HiDPI screens. It is redrawn
 * only when its size or the theme changes; nothing animates, so it costs nothing while idle and
 * reduced motion has nothing to stop. Decorative: hidden from screen readers.
 */
export function DitherArt({ cell = 4, cx: centreX, cy: centreY, strength, className }: DitherArtProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const box = ref.current;
    const canvas = box?.firstElementChild;
    if (!box || !(canvas instanceof HTMLCanvasElement)) return;
    let drawn = "";
    let frame = 0;

    const draw = () => {
      frame = 0;
      const w = box.clientWidth;
      const h = box.clientHeight;
      if (!w || !h) return; // not laid out (hidden on narrow screens, or a test DOM)
      const dpr = window.devicePixelRatio || 1;
      const colour = getComputedStyle(canvas).color;
      const key = `${w}x${h}@${dpr}:${colour}`;
      if (key === drawn) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      drawn = key;
      const c = Math.max(1, Math.round(cell * dpr));
      const cols = Math.ceil((w * dpr) / c);
      const rows = Math.ceil((h * dpr) / c);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${canvas.width / dpr}px`;
      canvas.style.height = `${canvas.height / dpr}px`;
      const dots = ditherCells(cols, rows, { cx: centreX, cy: centreY, strength: strength ?? (isDark(colour) ? 0.82 : 1) });
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = colour;
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) if (dots[y * cols + x]) ctx.fillRect(x * c, y * c, c, c);
      }
    };
    const later = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };

    draw();
    // Redraw on a new size, a new screen density, or a theme change (the colour comes from CSS).
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(later);
    resize?.observe(box);
    const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
    scheme?.addEventListener?.("change", later);
    const themed = typeof MutationObserver === "undefined" ? null : new MutationObserver(later);
    const root = canvas.closest("[data-theme]");
    if (root) themed?.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("resize", later);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize?.disconnect();
      themed?.disconnect();
      scheme?.removeEventListener?.("change", later);
      window.removeEventListener("resize", later);
    };
  }, [cell, centreX, centreY, strength]);

  return (
    <div ref={ref} className={cx("dv-dither", className)} aria-hidden="true">
      <canvas />
    </div>
  );
}
