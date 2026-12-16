import type { FileItem, TreeNode } from "../src";

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
export const NOW = new Date(2026, 11, 16, 15, 0);

const sayan = { name: "Sayan" };
const rohit = { name: "Rohit Das" };

export const session1: FileItem[] = [
  ...[381, 532, 616, 542, 451, 561, 707, 550].map((mb, i) => ({
    id: `act${i + 1}`,
    name: `Act ${i + 1}.mp4`,
    kind: "video" as const,
    size: mb * MB,
    modified: new Date(2026, 11, 9, 20, i * 3),
    uploader: i === 5 ? rohit : sayan,
    starred: i === 1,
  })),
  { id: "extras", name: "Extras", kind: "folder", files: 14, size: 1.84 * GB, pieces: 214, modified: new Date(2026, 10, 30) },
  { id: "subs", name: "Subtitles", kind: "folder", files: 3, size: 1.4 * MB, pieces: 3, modified: new Date(2026, 11, 2) },
];

export const mixed: FileItem[] = [
  { id: "g-book1", name: "Book 1", kind: "folder", files: 64 },
  { id: "g-photos", name: "Photos", kind: "folder", files: 212 },
  { id: "g-act", name: "Act 3.mp4", kind: "video", size: 616 * MB, uploader: sayan },
  { id: "g-goa", name: "Goa beach.jpg", kind: "image", size: 6.2 * MB, uploader: rohit },
  { id: "g-sunset", name: "Sunset 04.png", kind: "image", size: 12.4 * MB, uploader: sayan, starred: true },
  { id: "g-zip", name: "Project backup.zip", kind: "archive", size: 3.08 * GB, uploader: sayan },
  { id: "g-pdf", name: "Script draft.pdf", kind: "doc", size: 2.1 * MB, uploader: sayan },
  { id: "g-mp3", name: "Theme song.mp3", kind: "audio", size: 8.4 * MB, uploader: rohit },
];

export function bigFolder(n = 5000): FileItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `clip${i}`,
    name: `Clip ${String(i + 1).padStart(4, "0")}.mp4`,
    kind: "video" as const,
    size: (40 + ((i * 7919) % 900)) * MB,
    modified: new Date(2026, 10, 1 + (i % 30), i % 24, i % 60),
    uploader: i % 3 ? sayan : rohit,
  }));
}

const sessions = (book: number): TreeNode[] =>
  Array.from({ length: 8 }, (_, i) => ({ id: `b${book}s${i + 1}`, label: `Session ${i + 1}`, icon: "folder" as const }));

export const tree: TreeNode[] = [
  { id: "backups", label: "Backups" },
  { id: "photos", label: "Photos", hasChildren: true },
  {
    id: "series",
    label: "The Series",
    iconOpen: "folderOpen",
    children: [
      { id: "b1", label: "Book 1", iconOpen: "folderOpen", children: sessions(1) },
      { id: "b2", label: "Book 2", iconOpen: "folderOpen", children: sessions(2) },
      { id: "b3", label: "Book 3", iconOpen: "folderOpen", children: sessions(3) },
    ],
  },
];

export async function loadPhotos(): Promise<TreeNode[]> {
  await new Promise((r) => setTimeout(r, 900));
  return ["2023", "2024", "2025", "Goa trip"].map((y) => ({ id: `ph-${y}`, label: y }));
}
