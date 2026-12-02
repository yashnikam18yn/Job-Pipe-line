import { createFileRoute } from "@tanstack/react-router";

// Google redirects here after consent. The page only forwards the one-time code to the dashboard
// tab that started the flow (validated origin), which exchanges it server-side with its own session.
export const Route = createFileRoute("/api/public/oauth/gmail/return")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { parseOAuthReturn, isValidState } = await import("@/lib/gmailOAuth");
        const { renderOAuthReturnPage } = await import("@/lib/oauthReturnPage");
        const { code, state, error } = parseOAuthReturn(new URL(request.url).search);
        let targetOrigin: string | null = null;
        if (isValidState(state)) {
          try {
            const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
            const { data } = await supabaseAdmin.from("gmail_oauth_states").select("origin").eq("state", state).maybeSingle();
            const allowed = process.env["APP_ORIGIN"]?.replace(/\/+$/, "");
            if (data?.origin && (!allowed || data.origin === allowed)) targetOrigin = data.origin;
          } catch (e) { console.error("oauth return lookup", e); }
        }
        const html = renderOAuthReturnPage({ state: isValidState(state) ? state : null, code, error, targetOrigin, redirectUri: process.env["GOOGLE_OAUTH_REDIRECT_URI"] ?? "(GOOGLE_OAUTH_REDIRECT_URI not set)" });
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            // Keep window.opener when possible; the BroadcastChannel covers browsers that sever it.
            "Cross-Origin-Opener-Policy": "unsafe-none",
          },
        });
      },
    },
  },
});
