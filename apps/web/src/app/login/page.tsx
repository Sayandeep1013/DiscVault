"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, type CSSProperties } from "react";
import { VaultMark } from "@/components/Blueprint";
import { busyMessage } from "@/lib/messages";

const ERROR_MESSAGES: Record<string, string> = {
  missing_params: "Sign-in failed: Discord did not send everything back. Try again.",
  invalid_state: "Sign-in expired or came from another tab. Try again.",
  auth_failed: "Discord turned down the sign-in. Try again.",
};

function LoginContent() {
  const params = useSearchParams();
  const error = params.get("error");

  return (
    <main className="min-h-screen relative z-10 flex items-center justify-center px-6 py-12">
      <div className="w-full max-w-5xl grid md:grid-cols-[1fr_1.15fr] gap-10 md:gap-14 items-center">
        <div className="order-2 md:order-1">
          <div className="flex items-center gap-3 text-blueprint-cyan mb-6">
            <VaultMark size={36} />
          </div>
          <h1 className="lettering text-6xl sm:text-7xl font-semibold leading-[0.9] text-blueprint-cyan">DiscVault</h1>
          <p className="text-blueprint-cyanDim text-lg mt-5 max-w-sm leading-relaxed">
            Keep big files in your own Discord server, and get them back whenever you need them.
          </p>

          {error && (
            <p className="text-red-400 text-sm mt-6 border-l-2 border-red-400 pl-3" role="alert">
              {error === "discord_busy" ? busyMessage(params.get("wait")) : ERROR_MESSAGES[error] ?? "Sign-in failed. Try again."}
            </p>
          )}

          <a
            href="/api/auth/login"
            className="lettering mt-8 inline-flex items-center gap-3 px-6 py-3 text-base font-semibold bg-blueprint-cyan text-blueprint-bg hover:bg-white transition-colors"
          >
            <svg width="20" height="20" aria-hidden="true" viewBox="0 0 71 55" fill="currentColor">
            <path d="M60.1045 4.8978C55.5792 2.8214 50.7265 1.2916 45.6527 0.41542C45.5603 0.39851 45.468 0.440769 45.4204 0.525289C44.7963 1.6353 44.105 3.0834 43.6209 4.2216C38.1637 3.4046 32.7345 3.4046 27.3892 4.2216C26.905 3.0581 26.1886 1.6353 25.5617 0.525289C25.5141 0.443589 25.4218 0.40133 25.3294 0.41542C20.2584 1.2888 15.4057 2.8186 10.8776 4.8978C10.8384 4.9147 10.8048 4.9429 10.7825 4.9795C1.57795 18.7309 -0.943561 32.1443 0.293408 45.3914C0.299005 45.4562 0.335386 45.5182 0.385761 45.5576C6.45866 50.0174 12.3413 52.7249 18.1147 54.5195C18.2071 54.5477 18.305 54.5139 18.3638 54.4378C19.7295 52.5728 20.9469 50.6063 21.9907 48.5383C22.0523 48.4172 21.9935 48.2735 21.8676 48.2256C19.9366 47.4931 18.0979 46.6 16.3292 45.5858C16.1893 45.5041 16.1781 45.304 16.3068 45.2082C16.679 44.9293 17.0513 44.6391 17.4067 44.3461C17.471 44.2926 17.5606 44.2813 17.6362 44.3151C29.2558 49.6202 41.8354 49.6202 53.3179 44.3151C53.3935 44.2785 53.4831 44.2898 53.5502 44.3433C53.9057 44.6363 54.2779 44.9293 54.6529 45.2082C54.7816 45.304 54.7732 45.5041 54.6333 45.5858C52.8646 46.6197 51.0259 47.4931 49.0921 48.2228C48.9662 48.2707 48.9102 48.4172 48.9718 48.5383C50.038 50.6034 51.2554 52.5699 52.5959 54.435C52.6519 54.5139 52.7526 54.5477 52.845 54.5195C58.6464 52.7249 64.529 50.0174 70.6019 45.5576C70.6551 45.5182 70.6887 45.459 70.6943 45.3942C72.1747 30.0791 68.2147 16.7757 60.1968 4.9823C60.1772 4.9429 60.1437 4.9147 60.1045 4.8978Z"/>
          </svg>
            Sign in with Discord
          </a>
          <p className="mt-4 text-blueprint-muted text-sm">Signing in only shares your Discord username.</p>
        </div>

        <figure className="order-1 md:order-2 text-blueprint-cyan">
          <VaultDrawing />
          <figcaption className="sr-only">Plan drawing of a vault door</figcaption>
          <dl className="lettering grid grid-cols-4 border border-blueprint-border text-[11px] mt-3">
            {[
              ["Project", "DiscVault"],
              ["Drawing", "Vault door, plan"],
              ["Scale", "1 : 1"],
              ["Sheet", "A-01"],
            ].map(([k, v], i) => (
              <div key={k} className={`px-2 py-1.5 ${i < 3 ? "border-r border-blueprint-border" : ""}`}>
                <dt className="uppercase text-blueprint-muted text-[10px]">{k}</dt>
                <dd className="text-blueprint-cyan text-[13px] font-semibold truncate">{v}</dd>
              </div>
            ))}
          </dl>
        </figure>
      </div>
    </main>
  );
}

/** Animation delay for one stroke of the drawing. */
const d = (delay: string) => ({ "--d": delay }) as CSSProperties;

/** Plan view of a vault door. Every line inks itself in once on load. */
function VaultDrawing() {
  const bolts = Array.from({ length: 12 }, (_, i) => (i * Math.PI * 2) / 12);
  const spokes = [0, 120, 240].map((a) => (a * Math.PI) / 180 - Math.PI / 2);
  const cx = 220, cy = 210;
  const stroke = { stroke: "currentColor", fill: "none" };
  return (
    <svg viewBox="0 0 540 420" className="ink w-full h-auto" aria-hidden="true">
      {/* wall opening, double line */}
      <rect x="40" y="30" width="360" height="360" pathLength={1} strokeWidth="1.4" {...stroke} style={d("0s")} />
      <rect x="54" y="44" width="332" height="332" pathLength={1} strokeWidth="0.8" strokeOpacity="0.6" {...stroke} style={d("0.15s")} />
      {/* centre lines */}
      <line className="fade" x1="20" y1={cy} x2="420" y2={cy} strokeWidth="0.7" strokeOpacity="0.55" {...stroke} style={{ strokeDasharray: "14 4 2 4", ...d("1.2s") }} />
      <line className="fade" x1={cx} y1="10" x2={cx} y2="410" strokeWidth="0.7" strokeOpacity="0.55" {...stroke} style={{ strokeDasharray: "14 4 2 4", ...d("1.2s") }} />
      {/* door */}
      <circle cx={cx} cy={cy} r="140" pathLength={1} strokeWidth="1.6" {...stroke} style={d("0.3s")} />
      <circle cx={cx} cy={cy} r="118" pathLength={1} strokeWidth="0.9" {...stroke} style={d("0.45s")} />
      <circle cx={cx} cy={cy} r="30" pathLength={1} strokeWidth="1.3" {...stroke} style={d("0.7s")} />
      <circle cx={cx} cy={cy} r="8" pathLength={1} strokeWidth="1" {...stroke} style={d("0.8s")} />
      {/* locking bolts */}
      {bolts.map((a, i) => (
        <line key={i} x1={cx + Math.cos(a) * 128} y1={cy + Math.sin(a) * 128} x2={cx + Math.cos(a) * 154} y2={cy + Math.sin(a) * 154}
          pathLength={1} strokeWidth="3" {...stroke} style={d(`${0.6 + i * 0.03}s`)} />
      ))}
      {/* handle */}
      {spokes.map((a, i) => (
        <g key={i}>
          <line x1={cx + Math.cos(a) * 30} y1={cy + Math.sin(a) * 30} x2={cx + Math.cos(a) * 84} y2={cy + Math.sin(a) * 84}
            pathLength={1} strokeWidth="1.3" {...stroke} style={d(`${0.85 + i * 0.05}s`)} />
          <circle cx={cx + Math.cos(a) * 92} cy={cy + Math.sin(a) * 92} r="8" pathLength={1} strokeWidth="1.3" {...stroke}
            style={d(`${0.95 + i * 0.05}s`)} />
        </g>
      ))}
      {/* hinges */}
      <rect x="62" y="120" width="12" height="34" pathLength={1} strokeWidth="1" {...stroke} style={d("0.9s")} />
      <rect x="62" y="266" width="12" height="34" pathLength={1} strokeWidth="1" {...stroke} style={d("0.95s")} />
      {/* dimension: door diameter */}
      <g className="fade" style={d("1.4s")}>
        <line x1="80" y1="404" x2="360" y2="404" strokeWidth="0.8" {...stroke} />
        <line x1="80" y1="396" x2="80" y2="412" strokeWidth="0.8" {...stroke} />
        <line x1="360" y1="396" x2="360" y2="412" strokeWidth="0.8" {...stroke} />
        <path d="M80 404l9-3v6zM360 404l-9-3v6z" fill="currentColor" />
        <text x="220" y="393" textAnchor="middle" fill="currentColor" fontSize="13" style={{ fontFamily: "var(--font-draft)" }}>Any file size</text>
      </g>
      {/* notes with leaders */}
      <g className="fade" style={d("1.55s")}>
        <polyline points="400,70 438,50 532,50" strokeWidth="0.8" {...stroke} />
        <circle cx="400" cy="70" r="2.2" fill="currentColor" />
        <text x="440" y="44" fill="currentColor" fontSize="13" style={{ fontFamily: "var(--font-draft)" }}>Your own</text>
        <text x="440" y="66" fill="currentColor" fontSize="13" style={{ fontFamily: "var(--font-draft)" }}>Discord server</text>
      </g>
      <g className="fade" style={d("1.7s")}>
        <polyline points={`${cx + Math.cos(0.52) * 154},${cy + Math.sin(0.52) * 154} 438,330 532,330`} strokeWidth="0.8" {...stroke} />
        <circle cx={cx + Math.cos(0.52) * 154} cy={cy + Math.sin(0.52) * 154} r="2.2" fill="currentColor" />
        <text x="440" y="324" fill="currentColor" fontSize="13" style={{ fontFamily: "var(--font-draft)" }}>Files kept as</text>
        <text x="440" y="346" fill="currentColor" fontSize="13" style={{ fontFamily: "var(--font-draft)" }}>9 MB pieces</text>
      </g>
    </svg>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginContent />
    </Suspense>
  );
}
