import { useEffect, useState } from "react";
import { Check } from "lucide-react";

const GUIDE_KEY = "setup-guide-checked";
type GuideState = Record<string, boolean>;

function loadChecks(): GuideState {
  try { return JSON.parse(localStorage.getItem(GUIDE_KEY) ?? "{}") as GuideState; } catch { return {}; }
}

function Step({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  const [done, setDone] = useState(false);
  useEffect(() => { setDone(!!loadChecks()[id]); }, [id]);
  const toggle = () => {
    const next = { ...loadChecks(), [id]: !done };
    setDone(!done);
    try { localStorage.setItem(GUIDE_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  };
  return (
    <li className="flex gap-3">
      <button
        aria-label={done ? `Uncheck: ${title}` : `Mark done: ${title}`}
        className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded border ${done ? "border-primary bg-primary text-primary-foreground" : ""}`}
        onClick={toggle}
      >
        {done && <Check className="size-3.5" />}
      </button>
      <div className="min-w-0">
        <p className={`font-medium ${done ? "text-muted-foreground line-through" : ""}`}>{title}</p>
        <div className="mt-1 space-y-1 text-sm text-muted-foreground">{children}</div>
      </div>
    </li>
  );
}

export function SetupGuide() {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="card-elevated space-y-4 p-5">
        <div>
          <p className="label-mono">Set up (once)</p>
          <p className="mt-1 text-sm text-muted-foreground">Everything lives in your own Supabase project — jobs, contacts, settings and resume — so any laptop sees the same data after you sign in.</p>
        </div>
        <ol className="space-y-4">
          <Step id="gmail" title="Connect your own Gmail">
            <p>Search & template → <b>Connect my Gmail</b>. Allow every permission (read for bounce checks, send for outreach). Emails only ever go out from your own Gmail.</p>
            <p>If Google shows <span className="font-mono">redirect_uri_mismatch</span>, open the Gmail connection diagnostic, copy the redirect URI shown there and add it in Google Cloud Console → Credentials → your OAuth client.</p>
            <p>While the OAuth consent screen is in “Testing”, add your Gmail as a test user. Google expires test refresh tokens after 7 days — reconnect when the dashboard says “reconnect required”.</p>
          </Step>
          <Step id="sender" title="Set the From email">
            <p>It must match the connected Gmail. If it doesn't, sending pauses until you reconnect as that address — nothing is sent from the wrong account.</p>
          </Step>
          <Step id="keys" title="Add contact-finder keys (optional)">
            <p>Apollo (only verified emails kept), Snov.io (free, Gmail sign-up OK) and Hunter are tried in that order. Without keys, the app builds “likely” emails from public LinkedIn names + the company's email format.</p>
            <p>If a key expires or runs out of credits, its card shows the error — paste a new key there.</p>
          </Step>
          <Step id="resume" title="Upload your resume">
            <p>Search & template → Upload PDF. It's attached to every email. (A tracked “View my resume” link and open tracking are added only when the app runs on a public https website, never from localhost.)</p>
          </Step>
          <Step id="search" title="Check keywords, location, experience cap">
            <p>Separate roles with commas or new lines; multi-word roles stay together. Jobs older than 24 hours, senior titles and anything above your experience cap are skipped. Your employer is always excluded.</p>
          </Step>
        </ol>
      </section>

      <section className="card-elevated space-y-4 p-5">
        <div>
          <p className="label-mono">Daily flow</p>
        </div>
        <ol className="space-y-4">
          <Step id="find" title="Find jobs, then find contacts">
            <p><b>Find jobs</b> only searches — it never emails. Jobs appear as each keyword finishes. <b>Find all contacts</b> works through new jobs one by one and survives a refresh.</p>
            <p>If LinkedIn blocks the server, the run log says so and a Firecrawl backup search is used. The free local LinkedIn tool (Jobs tab) searches from your own computer instead.</p>
          </Step>
          <Step id="review" title="Review and approve">
            <p>Edit subject and body, check “likely” emails, then Approve. Use <b>Send template test to me</b> — it goes only to your connected Gmail with the real template and resume.</p>
          </Step>
          <Step id="send" title="Send">
            <p>Send one company at a time from Contacts & emails, or <b>Send all waiting emails</b>. The daily limit is a safety cap; <b>Reset daily limit</b> restarts the count.</p>
          </Step>
          <Step id="track" title="Track results">
            <p>The Sent tab shows bounces (read from your Gmail), opens and resume-link clicks. No bounce is not proof of delivery.</p>
          </Step>
          <Step id="auto" title="Automatic hourly run (optional)">
            <p>Turn on “Run automatically”. The scheduler calls the app hourly; each call does one small step (find jobs, then one job's contacts, then a few approved sends).</p>
          </Step>
          <Step id="naukri" title="Naukri profile reminders">
            <p>Morning (8–12 IST) and evening (21–23 IST) reminders live in the Naukri tab. The optional local Naukri helper runs only on your computer.</p>
          </Step>
        </ol>
      </section>
    </div>
  );
}
