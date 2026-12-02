// HTML for /api/public/oauth/gmail/return. It never exchanges the code itself: it hands the one-time code
// to the authenticated opener (postMessage to the validated origin, or a nonce-scoped BroadcastChannel when
// Google severed window.opener), waits for the opener's acknowledgement, then closes.
import { channelName, classifyGoogleError, OAUTH_ACK, OAUTH_MESSAGE } from "./gmailOAuth";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function renderOAuthReturnPage(o: { state: string | null; code: string | null; error: string | null; targetOrigin: string | null; redirectUri: string }) {
  const problem = o.error
    ? classifyGoogleError(o.error, o.redirectUri)
    : !o.targetOrigin
      ? { title: "This sign-in link is not valid", fix: "It expired or was opened outside the dashboard. Close this window and click Connect my Gmail again." }
      : null;
  const payload = problem && !o.error ? null : { type: OAUTH_MESSAGE, state: o.state, code: o.error ? null : o.code, error: o.error };
  const script = payload && o.targetOrigin
    ? `<script>
(() => {
  const payload = ${JSON.stringify(payload).replace(/</g, "\\u003c")};
  const target = ${JSON.stringify(o.targetOrigin)};
  const status = document.getElementById("status");
  let acked = false, bc = null;
  const done = (ok, detail) => {
    if (acked) return; acked = true;
    status.textContent = ok ? "Gmail connected. This window will close." : ("Could not finish: " + (detail || "unknown error") + ". You can close this window.");
    if (ok) setTimeout(() => window.close(), 800);
  };
  const onAck = (data) => { if (data && data.type === ${JSON.stringify(OAUTH_ACK)} && data.state === payload.state) done(!!data.ok, data.detail); };
  window.addEventListener("message", (e) => { if (e.origin === target) onAck(e.data); });
  try { bc = new BroadcastChannel(${JSON.stringify(channelName(o.state ?? ""))}); bc.onmessage = (e) => onAck(e.data); } catch {}
  const send = () => {
    if (acked) return;
    try { if (window.opener && !window.opener.closed) window.opener.postMessage(payload, target); } catch {}
    try { bc && bc.postMessage(payload); } catch {}
  };
  send(); const t = setInterval(() => { if (acked) clearInterval(t); else send(); }, 1000);
  // Same-tab flow (or no dashboard listening): hand the one-time code back to the dashboard in this tab.
  const backHere = () => {
    if (acked) return; acked = true; clearInterval(t);
    const q = new URLSearchParams({ gmail_state: payload.state || "" });
    if (payload.code) q.set("gmail_code", payload.code); else q.set("gmail_error", payload.error || "unknown");
    status.textContent = "Returning to your dashboard…";
    window.location.replace(target + "/?" + q.toString());
  };
  setTimeout(() => { if (!acked && (!window.opener || window.opener.closed)) backHere(); }, 2500);
  setTimeout(() => { if (!acked) backHere(); }, 15000);
})();
</script>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connecting Gmail…</title>
<style>body{font-family:system-ui,sans-serif;background:#f8f5ef;color:#2a241f;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}main{max-width:520px;background:#fdfbf7;border:1px solid #e2dccf;border-radius:8px;padding:24px}code{background:#eee8dc;padding:2px 4px;border-radius:4px;word-break:break-all}</style></head>
<body><main>${problem
    ? `<h1 style="font-size:18px">${esc(problem.title)}</h1><p>${esc(problem.fix)}</p><p style="font-size:13px;color:#6b6259">Redirect URI this app uses: <code>${esc(o.redirectUri)}</code></p>`
    : `<h1 style="font-size:18px">Connecting Gmail…</h1>`}
<p id="status" style="font-size:14px">${problem ? "" : "Finishing sign-in in your dashboard…"}</p></main>${script}</body></html>`;
}
