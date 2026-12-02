import { useCallback, useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { completeGmailConnectFn, disconnectGmailFn, gmailOverviewFn, gmailRedirectInfoFn, startGmailConnectFn } from "@/lib/gmail.functions";
import { channelName, classifyGoogleError, OAUTH_ACK, OAUTH_MESSAGE, type OAuthReturnMessage } from "@/lib/gmailOAuth";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmButton } from "@/components/confirm-button";
import { Copy, Loader2, Mail, RotateCw, Stethoscope, Unplug } from "lucide-react";
import { toast } from "sonner";

type Overview = Awaited<ReturnType<typeof gmailOverviewFn>>;

/** Popup OAuth: the return page hands us the one-time code; we exchange it server-side with our own session. */
function waitForOAuthReturn(state: string): Promise<OAuthReturnMessage> {
  return new Promise((resolve, reject) => {
    let bc: BroadcastChannel | null = null;
    const cleanup = () => { window.removeEventListener("message", onMessage); bc?.close(); clearTimeout(timeout); };
    const accept = (data: unknown) => {
      const m = data as OAuthReturnMessage | null;
      if (!m || m.type !== OAUTH_MESSAGE || m.state !== state) return;
      cleanup();
      resolve(m);
    };
    const onMessage = (e: MessageEvent) => { if (e.origin === window.location.origin) accept(e.data); };
    window.addEventListener("message", onMessage);
    try { bc = new BroadcastChannel(channelName(state)); bc.onmessage = (e) => accept(e.data); } catch { /* old browser */ }
    // Google may sever window.opener (COOP), so popup.closed is unreliable; give up only after the timeout.
    const timeout = setTimeout(() => { cleanup(); reject(new Error("Gmail sign-in timed out. Click Connect my Gmail again.")); }, 5 * 60_000);
  });
}

function ack(state: string, ok: boolean, detail?: string, popup?: Window | null) {
  const msg = { type: OAUTH_ACK, state, ok, detail };
  try { popup?.postMessage(msg, window.location.origin); } catch { /* severed */ }
  try { const bc = new BroadcastChannel(channelName(state)); bc.postMessage(msg); setTimeout(() => bc.close(), 500); } catch { /* old browser */ }
}

export function GmailConnectionCard({ senderEmail, onChanged }: { senderEmail: string | null; onChanged: () => Promise<void> | void }) {
  const overview = useServerFn(gmailOverviewFn);
  const start = useServerFn(startGmailConnectFn);
  const complete = useServerFn(completeGmailConnectFn);
  const disconnect = useServerFn(disconnectGmailFn);
  const redirectInfo = useServerFn(gmailRedirectInfoFn);
  const [state, setState] = useState<Overview | null>(null);
  const [redirect, setRedirect] = useState<{ redirectUri: string | null; configured: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [diagText, setDiagText] = useState("");
  const [loadError, setLoadError] = useState("");

  const refresh = useCallback(async () => {
    try { setState(await overview()); setLoadError(""); } catch (e) { setLoadError((e as Error).message); }
  }, [overview]);
  useEffect(() => { void refresh(); void redirectInfo().then(setRedirect).catch(() => {}); }, [refresh, redirectInfo]);

  async function connect() {
    setBusy(true);
    // Open the popup synchronously (before awaiting) so browsers don't block it.
    const popup = window.open("about:blank", "gmail-oauth", "width=520,height=680");
    if (!popup) { setBusy(false); toast.error(classifyGoogleError("popup blocked").fix); return; }
    let stateToken = "";
    try {
      const r = await start({ data: { origin: window.location.origin, loginHint: senderEmail ?? null } });
      stateToken = r.state;
      popup.location.href = r.authUrl;
      const m = await waitForOAuthReturn(r.state);
      if (m.error || !m.code) {
        const c = classifyGoogleError(m.error ?? "unknown", r.redirectUri);
        ack(r.state, false, c.title, popup);
        throw new Error(`${c.title}: ${c.fix}`);
      }
      try {
        const done = await complete({ data: { state: r.state, code: m.code } });
        ack(r.state, true, undefined, popup);
        toast.success(done.missingScopes.length ? `Connected ${done.email}, but some permissions were not granted — reconnect and tick every box.` : `Gmail connected: ${done.email}`);
      } catch (e) {
        ack(r.state, false, (e as Error).message, popup);
        throw e;
      }
      await refresh();
      await onChanged();
    } catch (e) {
      if (!stateToken) try { popup.close(); } catch { /* ignore */ }
      toast.error((e as Error).message, { duration: 12000 });
    } finally {
      setBusy(false);
    }
  }

  const own = state?.own;
  const mismatch = senderEmail && own?.email && senderEmail.toLowerCase() !== own.email.toLowerCase();
  const diag = diagText.trim() ? classifyGoogleError(diagText, redirect?.redirectUri ?? undefined) : null;

  return (
    <div className="card-elevated space-y-4 p-5">
      <div className="flex flex-wrap items-center gap-2">
        <Mail className="size-4 text-muted-foreground" />
        <p className="label-mono">Your Gmail (sending + bounce checks)</p>
        {own && (own.connected
          ? <Badge className="bg-success text-success-foreground">connected</Badge>
          : own.status === "reconnect_required"
            ? <Badge variant="destructive">reconnect required</Badge>
            : <Badge variant="outline">not connected</Badge>)}
      </div>
      {loadError && <p role="alert" className="text-sm text-destructive">{loadError}</p>}
      {redirect && !redirect.configured && (
        <p role="alert" className="text-sm text-destructive">The server is missing GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET / GOOGLE_OAUTH_REDIRECT_URI. See README → Google Cloud OAuth setup.</p>
      )}
      <div className="text-sm">
        {own?.email ? <p>Account: <span className="font-mono">{own.email}</span></p> : <p className="text-muted-foreground">No Gmail connected. Emails are only ever sent from your own Gmail.</p>}
        {own?.email && (
          <p className="text-xs text-muted-foreground">
            Permissions: send {own.canSend ? "✓" : "✗"} · read (bounces) {own.canRead ? "✓" : "✗"}{own.checkedAt ? ` · checked ${new Date(own.checkedAt).toLocaleString()}` : ""}
          </p>
        )}
        {own?.lastError && <p className="mt-1 text-xs text-destructive">{own.lastError}</p>}
        {mismatch && <p role="status" className="mt-1 text-sm text-destructive">Sending paused: your From email is {senderEmail}, but the connected Gmail is {own?.email}. Reconnect as {senderEmail} or change the From email.</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || (redirect ? !redirect.configured : false)} onClick={connect}>
          {busy ? <Loader2 className="animate-spin" /> : <Mail />} {own?.email ? "Reconnect Gmail" : "Connect my Gmail"}
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => void refresh()}><RotateCw /> Refresh status</Button>
        {own?.email && (
          <ConfirmButton variant="outline" title="Disconnect Gmail?" description="Sending and bounce checks stop until you connect again. Google access is revoked." confirmLabel="Disconnect"
            onConfirm={async () => { try { await disconnect(); toast.success("Gmail disconnected"); await refresh(); await onChanged(); } catch (e) { toast.error((e as Error).message); } }}>
            <Unplug /> Disconnect
          </ConfirmButton>
        )}
      </div>

      <details className="rounded-md border p-3 text-sm">
        <summary className="flex cursor-pointer items-center gap-2 font-medium"><Stethoscope className="size-4" /> Gmail connection diagnostic</summary>
        <div className="mt-3 space-y-3">
          <div>
            <p className="text-muted-foreground">Redirect URI to add in Google Cloud Console → Credentials → your OAuth client → Authorized redirect URIs:</p>
            <div className="mt-1 flex items-center gap-2">
              <code className="break-all rounded bg-muted px-2 py-1 font-mono text-xs">{redirect?.redirectUri ?? "(GOOGLE_OAUTH_REDIRECT_URI not set)"}</code>
              {redirect?.redirectUri && (
                <Button size="sm" variant="ghost" onClick={() => navigator.clipboard.writeText(redirect.redirectUri!).then(() => toast.success("Copied"), () => toast.error("Copy failed"))}><Copy /></Button>
              )}
            </div>
          </div>
          <Textarea rows={3} placeholder="Paste the error Google showed you (e.g. Error 400: redirect_uri_mismatch)" value={diagText} onChange={(e) => setDiagText(e.target.value)} />
          {diag && (
            <div role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3">
              <p className="font-medium">{diag.title}</p>
              <p className="mt-1 text-muted-foreground">{diag.fix}</p>
            </div>
          )}
        </div>
      </details>

      {state?.isManager && (
        <div className="rounded-md border p-3">
          <p className="label-mono">Everyone's Gmail status (metadata only)</p>
          <ul className="mt-2 space-y-1 text-xs">
            {(state.everyone ?? []).length === 0 && <li className="text-muted-foreground">No connections yet.</li>}
            {(state.everyone ?? []).map((r) => (
              <li key={r.userId} className="flex flex-wrap gap-2">
                <span className="font-mono">{r.email ?? "(no email)"}</span>
                <span className={r.status === "connected" ? "text-success" : "text-destructive"}>{r.status}</span>
                {r.checkedAt && <span className="text-muted-foreground">{new Date(r.checkedAt).toLocaleString()}</span>}
                {r.lastError && <span className="text-destructive">{r.lastError}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
