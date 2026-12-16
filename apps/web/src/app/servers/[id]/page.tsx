import { redirect } from "next/navigation";

// Server settings moved into the drive: its People and Invite dialogs, and Settings > Your drives.
export default async function ServerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/drive/${encodeURIComponent(id)}`);
}
