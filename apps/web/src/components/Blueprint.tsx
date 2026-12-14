// Small drawing primitives shared by the blueprint pages.

/** The DiscVault mark: a vault door in plan, drawn in single lines. */
export function VaultMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
      <rect x="1.5" y="1.5" width="29" height="29" />
      <circle cx="16" cy="16" r="10" />
      <circle cx="16" cy="16" r="3.5" />
      <path d="M16 6v6.5M16 19.5V26M6 16h6.5M19.5 16H26" />
      <path d="M1.5 9.5h2.5M1.5 22.5h2.5" strokeWidth="2" />
    </svg>
  );
}

const MAX_TICKS = 40;

/**
 * A dimension line across the full width: arrowheads at both ends, the size
 * written above, and a tick where each stored piece begins. Past 40 pieces the
 * ticks are schematic; the count below is exact.
 */
export function DimensionLine({ label, parts }: { label: string; parts: number }) {
  const ticks = Math.max(1, Math.min(parts, MAX_TICKS));
  const inner = Array.from({ length: ticks - 1 }, (_, i) => ((i + 1) / ticks) * 100);
  return (
    <div className="w-full" role="img" aria-label={`${label}, stored in ${parts} piece${parts === 1 ? "" : "s"}`}>
      <div className="lettering text-center text-[13px] font-semibold text-blueprint-cyan leading-none mb-1">{label}</div>
      <svg className="w-full h-4 block text-blueprint-cyan" viewBox="0 0 100 16" preserveAspectRatio="none" aria-hidden="true">
        {/* extension lines */}
        <line x1="0.4" y1="0" x2="0.4" y2="16" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        <line x1="99.6" y1="0" x2="99.6" y2="16" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        {/* dimension line */}
        <line x1="0.4" y1="8" x2="99.6" y2="8" stroke="currentColor" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        {/* piece boundaries */}
        {inner.map((x) => (
          <line key={x} x1={x} y1="4.5" x2={x} y2="11.5" stroke="currentColor" strokeOpacity="0.7" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
      {/* arrowheads stay sharp because they are drawn outside the stretched SVG */}
      <div className="relative -mt-[12px] h-2 pointer-events-none" aria-hidden="true">
        <svg className="absolute left-[1px] top-0 text-blueprint-cyan" width="7" height="8" viewBox="0 0 7 8"><path d="M0 4L7 1.2V6.8Z" fill="currentColor" /></svg>
        <svg className="absolute right-[1px] top-0 text-blueprint-cyan" width="7" height="8" viewBox="0 0 7 8"><path d="M7 4L0 1.2V6.8Z" fill="currentColor" /></svg>
      </div>
      <div className="text-center text-[11px] text-blueprint-muted mt-1.5">
        {parts.toLocaleString("en-IN")} piece{parts === 1 ? "" : "s"}
      </div>
    </div>
  );
}
