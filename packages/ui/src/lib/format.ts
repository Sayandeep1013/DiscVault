/** The size of one piece on Discord. */
export const PIECE_BYTES = 9 * 1024 * 1024;

/** How many 9 MB pieces a file of `bytes` is cut into (at least one). */
export function piecesOf(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / PIECE_BYTES));
}

/** "381 MB", "4.24 GB", "512 bytes": three significant figures, trailing zeros dropped. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let b = bytes;
  let i = -1;
  do {
    b /= 1024;
    i++;
  } while (b >= 1024 && i < units.length - 1);
  const v = b < 10 ? b.toFixed(2) : b < 100 ? b.toFixed(1) : Math.round(b).toString();
  return `${v.includes(".") ? v.replace(/\.?0+$/, "") : v} ${units[i]}`;
}

export function formatCount(n: number): string {
  return n.toLocaleString("en-GB");
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** "Today, 13:30", "Yesterday, 09:12", "9 Dec", "9 Dec 2025". */
export function formatDate(input: Date | number | string, now: Date = new Date()): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 864e5);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getDate()} ${MON[d.getMonth()]}`;
  return `${d.getDate()} ${MON[d.getMonth()]} ${d.getFullYear()}`;
}

/** Natural, case-insensitive compare: "Act 2" before "Act 10". */
export const naturalCompare = (a: string, b: string): number =>
  a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

/** Two-letter initials for avatars and drive tiles: "Sayan's vault" -> "SV", "rohit" -> "R". */
export function initials(name: string): string {
  const words = name
    .replace(/'s\b/gi, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  const first = words[0]?.[0] ?? "?";
  const second = words.length > 1 ? (words[1]?.[0] ?? "") : "";
  return (first + second).toUpperCase();
}
