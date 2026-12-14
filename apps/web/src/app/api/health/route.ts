export const dynamic = "force-dynamic";

// Liveness only. This must NOT touch the database: Render's health checker
// (and any uptime monitor) calls it constantly, and a DB query here keeps
// Neon's compute awake 24/7, which burns the free monthly compute quota.
// The DB layer already retries once when Neon is waking from suspend.
export async function GET() {
  return new Response(JSON.stringify({ ok: true, ts: Date.now() }), {
    headers: { "Content-Type": "application/json" },
  });
}
