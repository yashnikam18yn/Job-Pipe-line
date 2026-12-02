import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, has, type Call } from "./fakeSupabase";

let resolver: (c: Call) => { data?: unknown; error?: unknown } = () => ({});
const fake = fakeSupabase((c) => resolver(c));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: fake.client }));

import { decryptConnectionKey, encryptConnectionKey, readConnectionKey } from "@/lib/connectionKeyCrypto.server";
import { clearTokenCache, getAccessToken, gmailPreflight, GmailNotConnectedError, GmailReconnectError } from "@/lib/gmailConnections.server";

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i + 1)));
const SCOPES = "https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";

beforeEach(() => {
  vi.stubEnv("APP_USER_CONNECTION_KEY_SECRET", KEY);
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_ID", "cid");
  vi.stubEnv("GOOGLE_OAUTH_CLIENT_SECRET", "secret");
  vi.stubEnv("GOOGLE_OAUTH_REDIRECT_URI", "https://app.test/api/public/oauth/gmail/return");
  clearTokenCache();
  fake.calls.length = 0;
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("refresh-token encryption (AES-256-GCM, iv12|tag16|ct)", () => {
  it("round-trips and uses the documented layout", async () => {
    const sealed = await encryptConnectionKey("1//refresh-token");
    const raw = atob(sealed);
    expect(raw.length).toBe(12 + 16 + "1//refresh-token".length);
    expect(await decryptConnectionKey(sealed)).toBe("1//refresh-token");
  });
  it("uses a fresh IV every time", async () => {
    expect(await encryptConnectionKey("x")).not.toBe(await encryptConnectionKey("x"));
  });
  it("refuses a different key", async () => {
    const sealed = await encryptConnectionKey("token");
    const other = new Uint8Array(32).fill(9);
    await expect(decryptConnectionKey(sealed, other)).rejects.toThrow(/Reconnect Gmail/);
  });
  it("rejects a key that is not 32 bytes", () => {
    expect(() => readConnectionKey(btoa("short"))).toThrow(/32 bytes/);
  });
});

async function connectionRow(status = "connected", scopes = SCOPES) {
  return { id: "conn-1", user_id: "u1", connector_id: "google_mail", connection_key_ciphertext: await encryptConnectionKey("refresh-1"), email: "me@gmail.com", scopes, status, last_error: null };
}

function mockGoogle(o: { token?: { status: number; body: unknown }; profile?: string }) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const u = String(url);
    if (u.startsWith("https://oauth2.googleapis.com/token")) return new Response(JSON.stringify(o.token?.body ?? { access_token: "at", scope: SCOPES, expires_in: 3600 }), { status: o.token?.status ?? 200 });
    if (u.endsWith("/profile")) return new Response(JSON.stringify({ emailAddress: o.profile ?? "me@gmail.com" }));
    return new Response("{}", { status: 404 });
  });
}

describe("per-user Gmail access", () => {
  it("says to connect Gmail when this user has no connection (no shared fallback)", async () => {
    resolver = () => ({ data: null });
    mockGoogle({});
    await expect(getAccessToken("u1")).rejects.toBeInstanceOf(GmailNotConnectedError);
  });
  it("only ever reads the caller's own connection row", async () => {
    const row = await connectionRow();
    resolver = (c) => (c.table === "app_user_connections" ? { data: row } : {});
    mockGoogle({});
    await getAccessToken("u1");
    const reads = fake.calls.filter((c) => c.table === "app_user_connections");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((c) => has(c, "eq", "user_id", "u1"))).toBe(true);
  });
  it("marks reconnect_required on invalid_grant", async () => {
    const row = await connectionRow();
    resolver = (c) => (c.table === "app_user_connections" ? { data: row } : {});
    mockGoogle({ token: { status: 400, body: { error: "invalid_grant" } } });
    await expect(getAccessToken("u1")).rejects.toBeInstanceOf(GmailReconnectError);
    const update = fake.calls.find((c) => c.table === "app_user_connections" && c.ops.some((o) => o.method === "update"));
    expect(JSON.stringify(update?.ops)).toContain("reconnect_required");
  });
});

describe("Gmail preflight", () => {
  it("passes when profile works, gmail.send is granted and the sender matches", async () => {
    const row = await connectionRow();
    resolver = (c) => (c.table === "app_user_connections" ? { data: row } : {});
    mockGoogle({});
    expect(await gmailPreflight("u1", "Me@Gmail.com")).toEqual({ ok: true, email: "me@gmail.com" });
  });
  it("fails closed when the saved sender differs from the connected account", async () => {
    const row = await connectionRow();
    resolver = (c) => (c.table === "app_user_connections" ? { data: row } : {});
    mockGoogle({});
    const r = await gmailPreflight("u1", "other@gmail.com");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/Sending paused/);
  });
  it("fails closed when gmail.send was not granted", async () => {
    const row = await connectionRow("connected", "https://www.googleapis.com/auth/gmail.readonly");
    resolver = (c) => (c.table === "app_user_connections" ? { data: row } : {});
    mockGoogle({ token: { status: 200, body: { access_token: "at", scope: "https://www.googleapis.com/auth/gmail.readonly", expires_in: 3600 } } });
    const r = await gmailPreflight("u1", null);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/send permission/);
  });
});
