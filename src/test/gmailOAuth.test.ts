import { describe, expect, it } from "vitest";
import {
  buildGoogleAuthUrl, classifyGoogleError, GMAIL_SCOPES, isValidState, missingScopes, parseOAuthReturn, pkceChallenge, sameOrigin,
} from "@/lib/gmailOAuth";
import { renderOAuthReturnPage } from "@/lib/oauthReturnPage";

describe("Google OAuth URL", () => {
  const url = new URL(buildGoogleAuthUrl({ clientId: "cid", redirectUri: "https://app.test/api/public/oauth/gmail/return", state: "s".repeat(40), codeChallenge: "chal", loginHint: "me@gmail.com" }));
  it("asks for exactly userinfo.email, gmail.readonly and gmail.send with offline access and consent", () => {
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")!.split(" ").sort()).toEqual([...GMAIL_SCOPES].sort());
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe("https://app.test/api/public/oauth/gmail/return");
    expect(url.searchParams.get("login_hint")).toBe("me@gmail.com");
  });
});

describe("PKCE", () => {
  it("matches the RFC 7636 test vector", async () => {
    expect(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("OAuth helpers", () => {
  it("validates state tokens", () => {
    expect(isValidState("a".repeat(43))).toBe(true);
    expect(isValidState("short")).toBe(false);
    expect(isValidState("<script>".repeat(8))).toBe(false);
  });
  it("parses the return query", () => {
    expect(parseOAuthReturn("?code=abc&state=xyz")).toEqual({ code: "abc", state: "xyz", error: null });
    expect(parseOAuthReturn("error=access_denied&state=x").error).toBe("access_denied");
  });
  it("detects a missing send scope", () => {
    expect(missingScopes("https://www.googleapis.com/auth/gmail.readonly")).toEqual(["https://www.googleapis.com/auth/gmail.send"]);
    expect(missingScopes(GMAIL_SCOPES.join(" "))).toEqual([]);
  });
  it("compares origins strictly", () => {
    expect(sameOrigin("https://app.test/", "https://app.test")).toBe(true);
    expect(sameOrigin("https://evil.test", "https://app.test")).toBe(false);
    expect(sameOrigin("http://app.test", "https://app.test")).toBe(false);
  });
});

describe("Gmail diagnostic", () => {
  it("explains redirect_uri_mismatch with the exact URI to add", () => {
    const r = classifyGoogleError("Error 400: redirect_uri_mismatch", "https://app.test/api/public/oauth/gmail/return");
    expect(r.kind).toBe("redirect_uri_mismatch");
    expect(r.fix).toContain("https://app.test/api/public/oauth/gmail/return");
  });
  it.each([
    ["Error 403: access_denied The developer hasn't given you access... only be accessed by developer-approved testers", "not_test_user"],
    ["access_denied", "access_denied"],
    ["Error 401: invalid_client", "invalid_client"],
    ["invalid_grant: Token has been expired or revoked.", "invalid_grant"],
    ["something odd", "unknown"],
  ])("classifies %s", (text, kind) => {
    expect(classifyGoogleError(text).kind).toBe(kind);
  });
});

describe("OAuth return page", () => {
  const state = "A".repeat(43);
  it("posts the code only to the validated opener origin and waits for an ack", () => {
    const html = renderOAuthReturnPage({ state, code: "the-code", error: null, targetOrigin: "https://app.test", redirectUri: "https://app.test/r" });
    expect(html).toContain('window.opener.postMessage(payload, target)');
    expect(html).toContain('"https://app.test"');
    expect(html).toContain(`role-radar-gmail-oauth-${state}`);
    expect(html).toContain("role-radar:gmail-oauth-ack");
    expect(html).not.toContain('postMessage(payload, "*")');
  });
  it("never forwards the code when the state is unknown", () => {
    const html = renderOAuthReturnPage({ state: null, code: "secret-code", error: null, targetOrigin: null, redirectUri: "https://app.test/r" });
    expect(html).not.toContain("secret-code");
    expect(html).not.toContain("<script>");
    expect(html).toContain("not valid");
  });
  it("shows redirect_uri_mismatch guidance", () => {
    const html = renderOAuthReturnPage({ state, code: null, error: "redirect_uri_mismatch", targetOrigin: "https://app.test", redirectUri: "https://app.test/api/public/oauth/gmail/return" });
    expect(html).toContain("Redirect URI mismatch");
    expect(html).toContain("https://app.test/api/public/oauth/gmail/return");
  });
});
