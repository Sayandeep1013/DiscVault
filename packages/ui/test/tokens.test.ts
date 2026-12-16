import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
 * WCAG 2.2 contrast for every text colour on every surface it can sit on, in light and dark
 * (UX audit item 11: the old grey text was 2.6:1). Text needs 4.5:1; frames at rest are graphics (3:1).
 */
// Vitest runs in packages/ui (jsdom gives import.meta.url an http scheme, so no file URL here).
const css = readFileSync(resolve(process.cwd(), "src/tokens/tokens.css"), "utf8");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block in tokens.css`);
  const body = css.slice(start, css.indexOf("\n}", start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--dv-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1] as string] = m[2] as string;
  return out;
}

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (c[0] as number) + 0.7152 * (c[1] as number) + 0.0722 * (c[2] as number);
};
export const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

const SURFACES = ["bg", "rail", "surface", "raised", "current", "hover", "press"];
const TEXTS = ["text", "text-2", "text-3", "warm"];

describe.each([
  ["light", block('[data-theme="light"]')],
  ["dark", block('[data-theme="dark"]')],
])("%s theme contrast", (_name, t) => {
  for (const fg of TEXTS) {
    for (const bg of SURFACES) {
      it(`${fg} on ${bg} is at least 4.5:1`, () => {
        expect(t[fg], `--dv-${fg}`).toBeDefined();
        expect(t[bg], `--dv-${bg}`).toBeDefined();
        expect(contrast(t[fg] as string, t[bg] as string)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
  it("button text on the primary and danger fills is at least 4.5:1", () => {
    expect(contrast(t["on-accent"] as string, t.accent as string)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(t["on-danger"] as string, t.danger as string)).toBeGreaterThanOrEqual(4.5);
  });
  it("frames at rest read as graphics (3:1 on the page)", () => {
    expect(contrast(t.frame as string, t.bg as string)).toBeGreaterThanOrEqual(3);
  });
});
