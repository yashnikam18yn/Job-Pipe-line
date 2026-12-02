import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

// Hourly scheduler target (Supabase pg_cron + pg_net, Vercel Cron or Cloudflare Cron Triggers).
// Requires `Authorization: Bearer <CRON_SECRET>`. Each call does ONE small resumable step per
// auto-enabled user, because scheduler calls can be cut short.
async function handle(request: Request) {
  const authFailure = await authenticateCronRequest(request);
  if (authFailure) return authFailure;

  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const { runStep } = await import("@/lib/outreach.server");
  const { data: users, error } = await supabaseAdmin.from("outreach_settings").select("user_id").eq("auto_enabled", true);
  if (error) return Response.json({ ok: false, error: error.message }, { status: 500 });
  const origin = process.env["APP_ORIGIN"]?.replace(/\/+$/, "") || new URL(request.url).origin;
  const results: Record<string, string[] | { error: string }> = {};
  for (const u of users ?? []) {
    try {
      results[u.user_id] = await runStep(supabaseAdmin, u.user_id, { origin });
    } catch (e) {
      console.error("daily-run failed", u.user_id, e);
      results[u.user_id] = { error: (e as Error).message };
    }
  }
  return Response.json({ ok: true, users: Object.keys(results).length });
}

export const Route = createFileRoute("/api/public/jobs/daily-run")({
  server: { handlers: { POST: ({ request }) => handle(request), GET: ({ request }) => handle(request) } },
});
