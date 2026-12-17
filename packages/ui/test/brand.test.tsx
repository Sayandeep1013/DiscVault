import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiscMark, DitherArt } from "../src";
import { DISC_STANDARD, discPieces, liftedDots, pixelCells, pixelMark } from "../src/brand/disc";
import { ditherCells } from "../src/brand/dither";

describe("the mark", () => {
  it("has eight pieces, the lifted one drawn as dots on whole units", () => {
    expect(discPieces()).toHaveLength(8);
    const dots = liftedDots(DISC_STANDARD).match(/M[\d.]+ [\d.]+/g) ?? [];
    expect(dots.length).toBeGreaterThan(20);
    for (const d of dots) {
      const [x, y] = d.slice(1).split(" ").map(Number) as [number, number];
      expect(x - Math.floor(x)).toBeCloseTo(0.1, 5);
      expect(y - Math.floor(y)).toBeCloseTo(0.1, 5);
      expect(x).toBeLessThan(32);
      expect(y).toBeLessThan(32);
    }
  });

  it("the 16 px mark sits on whole pixels inside a one-pixel margin", () => {
    const cells = pixelCells();
    expect(cells.some((c) => c.lifted)).toBe(true);
    for (const c of cells) {
      expect(c.x).toBeGreaterThanOrEqual(1);
      expect(c.y).toBeGreaterThanOrEqual(1);
      expect(c.x).toBeLessThanOrEqual(14);
      expect(c.y).toBeLessThanOrEqual(14);
    }
    expect(pixelMark().body).toMatch(/^M\d+ \d+h1v1h-1z/);
  });

  it("DiscMark draws the pixel mark at 16 px and the dotted one above", () => {
    const { container } = render(
      <>
        <DiscMark size={16} />
        <DiscMark size={28} />
      </>,
    );
    const [small, big] = Array.from(container.querySelectorAll("svg"));
    expect(small?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(big?.getAttribute("viewBox")).toBe("0 0 32 32");
    expect(big?.querySelectorAll(".dv-mark__pc")).toHaveLength(7);
    expect(big?.querySelectorAll(".dv-mark__lift")).toHaveLength(1);
  });
});

describe("the first screen's dither", () => {
  it("is the same on every load, with dots in the middle and none at the frame's edge", () => {
    const a = ditherCells(150, 200);
    const b = ditherCells(150, 200);
    expect(a).toEqual(b);
    const lit = a.reduce((n, v) => n + v, 0);
    expect(lit).toBeGreaterThan(150 * 200 * 0.1);
    expect(lit).toBeLessThan(150 * 200 * 0.6);
    for (let x = 0; x < 150; x++) {
      expect(a[x]).toBe(0);
      expect(a[199 * 150 + x]).toBe(0);
    }
  });

  it("renders a hidden canvas and draws nothing without a layout", () => {
    const { container } = render(<DitherArt />);
    const box = container.querySelector(".dv-dither");
    expect(box?.getAttribute("aria-hidden")).toBe("true");
    expect(box?.querySelector("canvas")).not.toBeNull();
  });
});
