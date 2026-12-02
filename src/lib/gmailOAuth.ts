// Browser-safe helpers for the direct Google OAuth popup flow (replaces the Lovable Gmail connector).

export const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
] as const;

export const GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

export const OAUTH_MESSAGE = "role-radar:gmail-oauth";
export const OAUTH_ACK = "role-radar:gmail-oauth-ack";
export const OAUTH_STATE_TTL_MS = 10 * 60_000;

export type OAuthReturnMessage = { type: typeof OAUTH_MESSAGE; state: string; code: string | null; error: string | null };
export type OAuthAckMessage = { type: typeof OAUTH_ACK; state: string; ok: boolean; detail?: string };

/** State doubles as the BroadcastChannel nonce: random, URL-safe, 32+ chars. */
export function isValidState(state: unknown): state is string {
  return typeof state === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(state);
}

export function channelName(state: string) {
  return `role-radar-gmail-oauth-${state}`;
}

export function buildGoogleAuthUrl(o: { clientId: string; redirectUri: string; state: string; codeChallenge: string; loginHint?: string | null }) {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    response_type: "code",
    scope: GMAIL_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state: o.state,
    code_challenge: o.codeChallenge,
    code_challenge_method: "S256",
    ...(o.loginHint ? { login_hint: o.loginHint } : {}),
  }).toString();
  return u.toString();
}

export function parseOAuthReturn(search: string): { code: string | null; state: string | null; error: string | null } {
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return { code: q.get("code"), state: q.get("state"), error: q.get("error") };
}

/** Parses a space-separated scope string and checks the ones we need are granted. */
export function missingScopes(granted: string | null | undefined, required: readonly string[] = [GMAIL_SEND_SCOPE]): string[] {
  const have = new Set((granted ?? "").split(/\s+/).filter(Boolean));
  return required.filter((s) => !have.has(s));
}

/** Same-origin check with normalisation (trailing slash, case). */
export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

export type GoogleErrorKind =
  | "redirect_uri_mismatch"
  | "access_denied"
  | "not_test_user"
  | "invalid_client"
  | "invalid_grant"
  | "insufficient_scope"
  | "popup_blocked"
  | "unknown";

/** Classify a pasted Google error (or an OAuth `error` param) into an actionable fix. */
export function classifyGoogleError(text: string, redirectUri = "<your GOOGLE_OAUTH_REDIRECT_URI>"): { kind: GoogleErrorKind; title: string; fix: string } {
  const t = text.toLowerCase();
  if (/redirect_uri_mismatch|redirect uri mismatch|doesn't comply with google's oauth 2\.0 policy/.test(t))
    return { kind: "redirect_uri_mismatch", title: "Redirect URI mismatch", fix: `In Google Cloud Console → APIs & Services → Credentials → your OAuth client → Authorized redirect URIs, add exactly: ${redirectUri} (same scheme, host, port and path, no trailing slash). Save, wait a minute, then reconnect.` };
  if (/has not completed the google verification|access blocked|not a test user|403: access_denied.*test|only be accessed by developer-approved testers/.test(t))
    return { kind: "not_test_user", title: "Your Google account is not an approved test user", fix: "Google Cloud Console → OAuth consent screen → Audience/Test users → add the Gmail address you are connecting, then retry." };
  if (/access_denied|denied access|user denied/.test(t))
    return { kind: "access_denied", title: "Access was declined", fix: "Click Connect my Gmail again and allow all requested permissions (read + send)." };
  if (/invalid_client|unauthorized_client|client.*not found|deleted_client/.test(t))
    return { kind: "invalid_client", title: "OAuth client ID/secret is wrong", fix: "Check GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET match a Web application OAuth client in Google Cloud Console." };
  if (/invalid_grant|token has been expired or revoked|bad request.*grant/.test(t))
    return { kind: "invalid_grant", title: "Gmail access expired or was revoked", fix: "Reconnect Gmail. If the consent screen is in Testing mode, Google expires refresh tokens after 7 days — publish the app or reconnect weekly." };
  if (/insufficient|scope|permission/.test(t))
    return { kind: "insufficient_scope", title: "Missing Gmail permission", fix: "Reconnect and tick every checkbox on Google's consent page (including 'Send email on your behalf')." };
  if (/popup|blocked/.test(t))
    return { kind: "popup_blocked", title: "The sign-in popup was blocked", fix: "Allow popups for this site and click Connect my Gmail again." };
  return { kind: "unknown", title: "Unrecognised Google error", fix: "Copy the full error text from Google's page and check the redirect URI, test users and client credentials in Google Cloud Console." };
}

/** Base64url without padding (for PKCE). */
export function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}
