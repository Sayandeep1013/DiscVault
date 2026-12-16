"use client";
import { DiscMark, DvRoot, type Theme, ToastProvider } from "@discvault/ui";
import { type ReactNode, useEffect, useState } from "react";
// A 1-bit mask (600 x 600, black dots on transparent), made by the restyle's tools/dither.py.
import dither from "./reel-dither.png";

// Next imports a picture as { src, width, height }; Vite (tests) as a URL string.
const ditherSrc = typeof dither === "string" ? dither : (dither as { src: string }).src;

/**
 * The split screen of sign-in and invites: on the left the DiscVault reel as an ordered dither, its
 * pieces scattering off to the upper right (the only dithered image in the app); on the right the
 * words and the one button.
 */
export function Split({ children, claim }: { children: ReactNode; claim?: ReactNode }) {
  const [theme, setTheme] = useState<Theme>("system");
  useEffect(() => {
    try {
      const t = window.localStorage.getItem("dv-theme");
      if (t === "light" || t === "dark" || t === "system") setTheme(t);
    } catch {
      /* ignore */
    }
  }, []);
  return (
    <DvRoot theme={theme} className="dv-site">
      <ToastProvider>
        <div className="dv-split">
          <div className="dv-split__art" data-surface="rail">
            <a href="/" className="dv-site__brand">
              <DiscMark size={26} variant="reverse" />
              <span>DiscVault</span>
            </a>
            {/* biome-ignore lint/performance/noImgElement: a static 1-bit picture, coloured by CSS per theme */}
            <img src={ditherSrc} alt="" width={600} height={600} className="dv-split__dither" decoding="async" />
            <p className="dv-split__claim">
              {claim ?? "Your files, kept in pieces on a Discord server you own. Big files too (the desktop app has no size limit), and they're yours to get back whenever you want."}
            </p>
          </div>
          <main className="dv-split__body">{children}</main>
        </div>
      </ToastProvider>
    </DvRoot>
  );
}

/** Discord's mark, for "Sign in with Discord". */
export function DiscordMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 71 55" fill="currentColor" aria-hidden="true">
      <path d="M60.1 4.9A58.5 58.5 0 0 0 45.6.4a40.6 40.6 0 0 0-1.9 3.8 54.3 54.3 0 0 0-16.3 0A40.6 40.6 0 0 0 25.5.4a58.4 58.4 0 0 0-14.6 4.5C1.6 18.7-1 32.1.3 45.4a58.9 58.9 0 0 0 17.8 9.1 43.9 43.9 0 0 0 3.8-6.2 38.2 38.2 0 0 1-6-2.9l1.5-1.1a42 42 0 0 0 36 0l1.5 1.1a38.3 38.3 0 0 1-6 2.9 43.6 43.6 0 0 0 3.8 6.2 58.7 58.7 0 0 0 17.8-9.1c1.5-15.3-2.5-28.6-10.5-40.5ZM23.7 37.3c-3.5 0-6.4-3.2-6.4-7.2s2.8-7.2 6.4-7.2 6.5 3.3 6.4 7.2c0 4-2.8 7.2-6.4 7.2Zm23.6 0c-3.5 0-6.4-3.2-6.4-7.2s2.8-7.2 6.4-7.2 6.5 3.3 6.4 7.2c0 4-2.8 7.2-6.4 7.2Z" />
    </svg>
  );
}
