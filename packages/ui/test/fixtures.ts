import type { FileItem } from "../src/lib/files";

export const MB = 1024 * 1024;

export function acts(n = 8): FileItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `act${i + 1}`,
    name: `Act ${i + 1}.mp4`,
    kind: "video" as const,
    size: (380 + ((i * 53) % 330)) * MB,
    modified: new Date(2026, 11, 9, 10, i),
    uploader: { name: "Sayan" },
  }));
}

export function many(n: number): FileItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `f${i}`,
    name: `Clip ${String(i).padStart(5, "0")}.mp4`,
    kind: "video" as const,
    size: (i % 50) * MB + MB,
  }));
}
