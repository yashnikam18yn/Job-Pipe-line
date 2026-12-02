// Per-user Gmail access via direct Google OAuth 2.0 + Gmail REST API.
// Each user's refresh token is AES-GCM encrypted in app_user_connections. No user can reach another
// user's mailbox: every call is keyed by the verified caller's user id. There is no shared fallback.

import { decryptConnectionKey, encryptConnectionKey } from "./connectionKeyCrypto.server";
import { GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE, missingScopes } from "./gmailOAuth";
import { resolveSenderEmail } from "./senderEmail";

export const CONNECTOR_ID = "google_mail";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";

export class GmailReconnectError extends Error {}
export class GmailNotConnectedError extends Error {}

export function oauthConfig(env: Record<string, string | undefined> = process.env) {
  const clientId = env["GOOGLE_OAUTH_CLIENT_ID"];
  const clientSecret = env["GOOGLE_OAUTH_CLIENT_SECRET"];
  const redirectUri = env["GOOGLE_OAUTH_REDIRECT_URI"];
  const missing = [!clientId && "GOOGLE_OAUTH_CLIENT_ID", !clientSecret && "GOOGLE_OAUTH_CLIENT_SECRET", !redirectUri && "GOOGLE_OAUTH_REDIRECT_URI"].filter(Boolean);
  if (missing.length) throw new Error(`Gmail is not configured on the server: set ${missing.join(", ")}.`);
  return { clientId: clientId!, clientSecret: clientSecret!, redirectUri: redirectUri! };
}

async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

type TokenCacheEntry = { token: string; scope: string; expiresAt: number };
const tokenCache = new Map<string, TokenCacheEntry>();

export function clearTokenCache(userId?: string) {
  if (userId) tokenCache.delete(userId); else tokenCache.clear();
}

async function markReconnect(userId: string, reason: string) {
  clearTokenCache(userId);
  const db = await admin();
  await db.from("app_user_connections").update({ status: "reconnect_required", last_error: reason.slice(0, 500), checked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("user_id", userId).eq("connector_id", CONNECTOR_ID);
}

export async function getConnection(userId: string) {
  const db = await admin();
  const { data, error } = await db.from("app_user_connections").select("*").eq("user_id", userId).eq("connector_id", CONNECTOR_ID).maybeSingle();
  if (error) throw new Error(`Could not read Gmail connection: ${error.message}`);
  return data;
}

/** Exchange an authorization code (PKCE) for tokens. Never retried. */
export async function exchangeCode(code: string, codeVerifier: string) {
  const cfg = oauthConfig();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: "authorization_code", code_verifier: codeVerifier }),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !j.access_token) throw new Error(`Google refused the sign-in: ${j.error ?? res.status}${j.error_description ? ` — ${j.error_description}` : ""}`);
  return { access_token: j.access_token, refresh_token: j.refresh_token, scope: j.scope, expires_in: j.expires_in };
}

/** Save (or replace) the user's encrypted refresh token after a successful consent. */
export async function saveConnection(userId: string, t: { access_token: string; refresh_token?: string | undefined; scope?: string | undefined; expires_in?: number | undefined }) {
  const db = await admin();
  const existing = await getConnection(userId);
  const refresh = t.refresh_token;
  if (!refresh && !existing?.connection_key_ciphertext) {
    throw new Error("Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and connect again.");
  }
  const profile = await fetch(`${GMAIL}/profile`, { headers: { Authorization: `Bearer ${t.access_token}` } });
  const pj = (await profile.json().catch(() => ({}))) as { emailAddress?: string };
  if (!profile.ok || !pj.emailAddress) throw new Error(`Connected, but Gmail did not return your address (status ${profile.status}).`);
  const now = new Date().toISOString();
  const { error } = await db.from("app_user_connections").upsert({
    user_id: userId,
    connector_id: CONNECTOR_ID,
    connection_key_ciphertext: refresh ? await encryptConnectionKey(refresh) : existing!.connection_key_ciphertext,
    email: pj.emailAddress.toLowerCase(),
    scopes: t.scope ?? null,
    status: "connected",
    last_error: null,
    checked_at: now,
    updated_at: now,
  }, { onConflict: "user_id,connector_id" });
  if (error) throw new Error(`Could not save the Gmail connection: ${error.message}`);
  tokenCache.set(userId, { token: t.access_token, scope: t.scope ?? "", expiresAt: Date.now() + Math.max(60, (t.expires_in ?? 3600) - 120) * 1000 });
  return pj.emailAddress.toLowerCase();
}

export async function disconnect(userId: string) {
  const conn = await getConnection(userId);
  if (conn?.connection_key_ciphertext) {
    try {
      const refresh = await decryptConnectionKey(conn.connection_key_ciphertext);
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(refresh)}`, { method: "POST" });
    } catch { /* revocation is best effort */ }
  }
  clearTokenCache(userId);
  const db = await admin();
  await db.from("app_user_connections").delete().eq("user_id", userId).eq("connector_id", CONNECTOR_ID);
}

/** Access token for this user only, refreshed on demand. */
export async function getAccessToken(userId: string, force = false): Promise<{ token: string; scope: string }> {
  const cached = tokenCache.get(userId);
  if (!force && cached && cached.expiresAt > Date.now()) return cached;
  const conn = await getConnection(userId);
  if (!conn?.connection_key_ciphertext) throw new GmailNotConnectedError("Sending paused — connect your own Gmail in Search & template.");
  if (conn.status === "reconnect_required" && !force) throw new GmailReconnectError(`Sending paused — reconnect Gmail in Search & template${conn.last_error ? ` (${conn.last_error})` : ""}.`);
  const refresh = await decryptConnectionKey(conn.connection_key_ciphertext);
  const cfg = oauthConfig();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; scope?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !j.access_token) {
    if (j.error === "invalid_grant" || res.status === 400 || res.status === 401) {
      const reason = `Google says access expired or was revoked (${j.error ?? res.status}).`;
      await markReconnect(userId, reason);
      throw new GmailReconnectError(`Sending paused — reconnect Gmail in Search & template. ${reason}`);
    }
    throw new Error(`Could not refresh Gmail access (${res.status}${j.error ? `: ${j.error}` : ""}).`);
  }
  const entry = { token: j.access_token, scope: j.scope ?? conn.scopes ?? "", expiresAt: Date.now() + Math.max(60, (j.expires_in ?? 3600) - 120) * 1000 };
  tokenCache.set(userId, entry);
  if (conn.status !== "connected" || (j.scope && j.scope !== conn.scopes)) {
    const db = await admin();
    await db.from("app_user_connections").update({ status: "connected", last_error: null, scopes: entry.scope, checked_at: new Date().toISOString() }).eq("id", conn.id);
  }
  return entry;
}

/** Authenticated Gmail REST call for this user. A 401 refreshes once; a second 401 marks reconnect_required. */
export async function gmailFetch(userId: string, path: string, init: RequestInit = {}): Promise<any> {
  let { token } = await getAccessToken(userId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${GMAIL}${path}`, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}) } });
    const text = await res.text();
    if (res.status === 401 && attempt === 0) {
      clearTokenCache(userId);
      ({ token } = await getAccessToken(userId, true));
      continue;
    }
    if (res.status === 401) {
      await markReconnect(userId, "Gmail rejected the access token (401).");
      throw new GmailReconnectError("Sending paused — reconnect Gmail in Search & template (Gmail returned 401).");
    }
    if (res.status === 403 && /insufficient|scope/i.test(text)) {
      throw new GmailReconnectError("Gmail permission missing — reconnect and allow sending and reading.");
    }
    if (!res.ok) throw new Error(`Gmail ${res.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }
  throw new Error("Gmail request failed");
}

export async function gmailProfileEmail(userId: string): Promise<string> {
  const p = await gmailFetch(userId, "/profile", { method: "GET" });
  if (typeof p.emailAddress !== "string") throw new Error("Gmail did not return a sender address. Reconnect Gmail.");
  return p.emailAddress.toLowerCase();
}

export type Preflight = { ok: true; email: string } | { ok: false; email: string | null; reason: string };

/**
 * Read-only check before any send or Run now: profile call works, gmail.send is granted, and the saved
 * sender matches the connected account. Nothing is sent and no contacts are claimed when this fails.
 */
export async function gmailPreflight(userId: string, preferredSender: string | null | undefined): Promise<Preflight> {
  let email: string | null = null;
  try {
    email = await gmailProfileEmail(userId);
    const { scope } = await getAccessToken(userId);
    const missing = missingScopes(scope, [GMAIL_SEND_SCOPE]);
    if (missing.length) return { ok: false, email, reason: "Sending paused — Gmail send permission was not granted. Reconnect Gmail and allow sending." };
    resolveSenderEmail(preferredSender, email);
    return { ok: true, email };
  } catch (e) {
    return { ok: false, email, reason: (e as Error).message };
  }
}

/** Metadata-only summary for the dashboard (never tokens). */
export async function connectionOverview(userId: string) {
  const conn = await getConnection(userId);
  if (!conn) return { connected: false as const, email: null, status: "not_connected", checkedAt: null, lastError: null, canRead: false, canSend: false };
  return {
    connected: conn.status === "connected",
    email: conn.email,
    status: conn.status,
    checkedAt: conn.checked_at,
    lastError: conn.last_error,
    canRead: missingScopes(conn.scopes, [GMAIL_READ_SCOPE]).length === 0,
    canSend: missingScopes(conn.scopes, [GMAIL_SEND_SCOPE]).length === 0,
  };
}
