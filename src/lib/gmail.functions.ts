import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

async function requestOrigin() {
  const { getRequest } = await import("@tanstack/react-start/server");
  try { return new URL(getRequest().url).origin; } catch { return null; }
}

/** APP_ORIGIN wins when set (it's what Google redirects back to); otherwise the request origin. */
async function appOrigin() {
  const configured = process.env["APP_ORIGIN"]?.replace(/\/+$/, "");
  return configured || (await requestOrigin());
}

export const gmailRedirectInfoFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async () => ({
    redirectUri: process.env["GOOGLE_OAUTH_REDIRECT_URI"] ?? null,
    configured: !!(process.env["GOOGLE_OAUTH_CLIENT_ID"] && process.env["GOOGLE_OAUTH_CLIENT_SECRET"] && process.env["GOOGLE_OAUTH_REDIRECT_URI"]),
  }));

export const startGmailConnectFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) => z.object({ origin: z.string().url().max(300), loginHint: z.string().email().max(255).nullish() }).parse(i))
  .handler(async ({ data, context }) => {
    const { oauthConfig } = await import("./gmailConnections.server");
    const { buildGoogleAuthUrl, pkceChallenge, randomToken, sameOrigin } = await import("./gmailOAuth");
    const cfg = oauthConfig();
    const expected = await appOrigin();
    if (!sameOrigin(data.origin, expected)) {
      throw new Error(`Open the dashboard at ${expected} to connect Gmail (this page is ${new URL(data.origin).origin}).`);
    }
    const state = randomToken(32);
    const verifier = randomToken(48);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // Clean up stale states for this user, then store the new one.
    await supabaseAdmin.from("gmail_oauth_states").delete().eq("user_id", context.userId);
    const { error } = await supabaseAdmin.from("gmail_oauth_states").insert({ state, user_id: context.userId, origin: new URL(data.origin).origin, code_verifier: verifier });
    if (error) throw new Error(`Could not start Gmail sign-in: ${error.message}`);
    return { authUrl: buildGoogleAuthUrl({ clientId: cfg.clientId, redirectUri: cfg.redirectUri, state, codeChallenge: await pkceChallenge(verifier), loginHint: data.loginHint ?? null }), state, redirectUri: cfg.redirectUri };
  });

export const completeGmailConnectFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) => z.object({ state: z.string().min(32).max(128), code: z.string().min(4).max(2048) }).parse(i))
  .handler(async ({ data, context }) => {
    const { OAUTH_STATE_TTL_MS } = await import("./gmailOAuth");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    // One-time use: delete returns the row only if it belongs to this signed-in user.
    const { data: rows, error } = await supabaseAdmin.from("gmail_oauth_states").delete().eq("state", data.state).eq("user_id", context.userId).select("*");
    if (error) throw new Error(error.message);
    const row = rows?.[0];
    if (!row) throw new Error("This Gmail sign-in link expired or belongs to another session. Click Connect my Gmail again.");
    if (Date.now() - new Date(row.created_at).getTime() > OAUTH_STATE_TTL_MS) throw new Error("Gmail sign-in took too long. Click Connect my Gmail again.");
    const g = await import("./gmailConnections.server");
    const tokens = await g.exchangeCode(data.code, row.code_verifier);
    const email = await g.saveConnection(context.userId, tokens);
    const missing = (await import("./gmailOAuth")).missingScopes(tokens.scope, ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly"]);
    return { email, missingScopes: missing };
  });

export const disconnectGmailFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const g = await import("./gmailConnections.server");
    await g.disconnect(context.userId);
    return { ok: true };
  });

/** Metadata about this user's own Gmail connection, plus everyone's status for gmail_status_managers. */
export const gmailOverviewFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const g = await import("./gmailConnections.server");
    const own = await g.connectionOverview(context.userId);
    const { data: mgr } = await context.supabase.from("gmail_status_managers").select("user_id").eq("user_id", context.userId).maybeSingle();
    let everyone: Array<{ userId: string; email: string | null; status: string; checkedAt: string | null; lastError: string | null }> | null = null;
    if (mgr) {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      const { data } = await supabaseAdmin.from("app_user_connections").select("user_id, email, status, checked_at, last_error").eq("connector_id", g.CONNECTOR_ID).order("checked_at", { ascending: false });
      everyone = (data ?? []).map((r) => ({ userId: r.user_id, email: r.email, status: r.status, checkedAt: r.checked_at, lastError: r.last_error }));
    }
    return { own, isManager: !!mgr, everyone };
  });
