import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";

export const addJobFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) =>
    z
      .object({ url: z.string().url().max(2000).optional(), text: z.string().max(20000).optional() })
      .refine((v) => v.url || v.text, "Provide a link or description")
      .parse(i),
  )
  .handler(async ({ data, context }) => {
    const m = await import("./outreach.server");
    const s = await m.getSettings(context.supabase, context.userId);
    const id = await m.addJob(context.supabase, context.userId, data, "manual", s);
    return { id };
  });

export const processJobFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) => z.object({ jobId: z.string().uuid() }).parse(i))
  .handler(async ({ data, context }) => {
    const m = await import("./outreach.server");
    const s = await m.getSettings(context.supabase, context.userId);
    await context.supabase.from("jobs").update({ status: "new" }).eq("id", data.jobId);
    const n = await m.processJob(context.supabase, context.userId, data.jobId, s);
    return { contacts: n };
  });

export const sendPendingFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d: { company?: string } | undefined) => ({ company: typeof d?.company === "string" && d.company.trim() ? d.company.trim().slice(0, 200) : null }))
  .handler(async ({ context, data }) => {
    const m = await import("./outreach.server");
    const s = await m.getSettings(context.supabase, context.userId);
    const count = await m.sentTodayCount(context.supabase, context.userId, s);
    const sent = await m.sendPending(context.supabase, context.userId, s, 50, await reqOrigin(), data.company);
    const capReached = !data.company && count >= s.daily_limit;
    return { sent, capReached, sentToday: count, dailyLimit: s.daily_limit };
  });

export const resetDailyLimitFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { error } = await context.supabase.from("outreach_settings")
      .update({ daily_reset_at: new Date().toISOString() }).eq("user_id", context.userId);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const runNowFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    return { log: await m.runStep(context.supabase, context.userId, { full: true, origin: await reqOrigin() }) };
  });

export const apolloKeyInfoFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin.from("apollo_keys").select("api_key, updated_at").eq("user_id", context.userId).maybeSingle();
    return data ? { hasKey: true, last4: data.api_key.slice(-4), updatedAt: data.updated_at } : { hasKey: false, last4: null, updatedAt: null };
  });

export const saveApolloKeyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) => z.object({ apiKey: z.string().trim().min(10).max(200) }).parse(i))
  .handler(async ({ data, context }) => {
    // Check the key works before saving it
    const res = await fetch("https://api.apollo.io/v1/auth/health", {
      headers: { "X-Api-Key": data.apiKey, "Cache-Control": "no-cache" },
    });
    const body = (await res.json().catch(() => ({}))) as { is_logged_in?: boolean };
    if (!res.ok || body.is_logged_in === false) {
      throw new Error(`Apollo rejected this key (status ${res.status}). Check it's copied correctly and not expired.`);
    }
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("apollo_keys")
      .upsert({ user_id: context.userId, api_key: data.apiKey, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    await supabaseAdmin
      .from("outreach_settings")
      .update({ apollo_status: "ok", apollo_error: null, apollo_checked_at: new Date().toISOString() })
      .eq("user_id", context.userId);
    return { ok: true };
  });

export const removeApolloKeyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await supabaseAdmin.from("apollo_keys").delete().eq("user_id", context.userId);
    await supabaseAdmin.from("outreach_settings").update({ apollo_status: "unknown", apollo_error: null }).eq("user_id", context.userId);
    return { ok: true };
  });

export const reviewQueueFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    const s = await m.getSettings(context.supabase, context.userId);
    const q = (status: string, limit: number) => context.supabase
      .from("contacts")
      .select("*, jobs(title, url, company)")
      .eq("send_status", status)
      .order("created_at", { ascending: false })
      .limit(limit);
    // Waiting-for-review first so new contacts are never hidden behind approved ones
    const [p, a] = await Promise.all([q("pending", 500), q("approved", 500)]);
    const data = [...(p.data ?? []), ...(a.data ?? [])];
    return data.map((c) => {
      const e = m.composeEmail(s, c as never);
      return {
        id: c.id, name: c.name, title: c.title, company: c.company, email: c.email, status: c.send_status, emailStatus: c.email_status, linkedinUrl: c.linkedin_url,
        jobTitle: (c as unknown as { jobs: { title: string } | null }).jobs?.title ?? "",
        subject: e.subject, body: e.body,
      };
    });
  });

export const updateReviewFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) =>
    z.object({
      id: z.string().uuid(),
      email: z.string().trim().email().max(255),
      name: z.string().trim().max(200),
      subject: z.string().trim().min(1).max(300),
      body: z.string().min(1).max(10000),
      status: z.enum(["pending", "approved", "skipped"]),
    }).parse(i),
  )
  .handler(async ({ data, context }) => {
    const { error } = await context.supabase
      .from("contacts")
      .update({ email: data.email.toLowerCase(), name: data.name, custom_subject: data.subject, custom_body: data.body, send_status: data.status })
      .eq("id", data.id);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const approveAllFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    // Approve all approves everything waiting, including likely (guessed) emails.
    await context.supabase.from("contacts").update({ send_status: "approved" }).eq("send_status", "pending");
    return { ok: true };
  });

/**
 * Sends a test of the real email (template + resume) ONLY to the server-verified Gmail address of the caller.
 * The browser never chooses the recipient. A history row is inserted BEFORE sending, then marked accepted/failed.
 * "Accepted" means Gmail accepted it for sending — not that it was delivered.
 */
export const testSendFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) =>
    z.object({ contactId: z.string().uuid().optional(), subject: z.string().min(1).max(300).optional(), body: z.string().min(1).max(10000).optional() }).parse(i ?? {}),
  )
  .handler(async ({ data, context }) => {
    const m = await import("./outreach.server");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const s = await m.getSettings(context.supabase, context.userId);
    // 1. Preflight: profile + scope + sender. Recipient = the verified profile address.
    const to = await m.requireGmailPreflight(context.userId, s.sender_email);
    // 2. Compose with the real template (or the edited review card text).
    let subject = data.subject;
    let body = data.body;
    if (!subject || !body) {
      let contact: any = null;
      if (data.contactId) {
        const { data: c } = await context.supabase.from("contacts").select("*, jobs(title, url, company)").eq("id", data.contactId).maybeSingle();
        contact = c;
      }
      if (!contact) {
        const { data: job } = await context.supabase.from("jobs").select("title, url, company").order("created_at", { ascending: false }).limit(1).maybeSingle();
        contact = { first_name: null, name: "", company: job?.company ?? null, title: null, custom_subject: null, custom_body: null, jobs: job ?? null };
      }
      const e = m.composeEmail(s, contact);
      subject = subject ?? e.subject;
      body = body ?? e.body;
    }
    // 3. History row first. If it cannot be saved we stop here (and never retry a send because of history).
    const { data: hist, error: histErr } = await supabaseAdmin.from("gmail_test_history")
      .insert({ user_id: context.userId, recipient: to, status: "pending", detail: `[TEST] ${subject}`.slice(0, 300) }).select("id").single();
    if (histErr || !hist) throw new Error(`Test not sent: could not record test history (${histErr?.message ?? "unknown"}).`);
    try {
      const r = await m.sendGmail(context.userId, to, to, `[TEST] ${subject}`, body, await m.loadResume(s), m.trackedHtml(body, null, null, false));
      await supabaseAdmin.from("gmail_test_history").update({ status: "accepted", completed_at: new Date().toISOString(), detail: `Accepted by Gmail (message ${r?.id ?? "?"})` }).eq("id", hist.id)
        .then(() => {}, (e: unknown) => console.error("test history update", e));
      return { to, status: "accepted" as const };
    } catch (e) {
      await supabaseAdmin.from("gmail_test_history").update({ status: "failed", completed_at: new Date().toISOString(), detail: String((e as Error).message).slice(0, 500) }).eq("id", hist.id)
        .then(() => {}, (err: unknown) => console.error("test history update", err));
      throw e;
    }
  });

export const gmailTestHistoryFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase.from("gmail_test_history").select("*").order("attempted_at", { ascending: false }).limit(20);
    if (error) throw new Error(error.message);
    return data ?? [];
  });

/** Read-only Gmail preflight for the dashboard banner. */
export const gmailSendingAuthorizationFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    const g = await import("./gmailConnections.server");
    const s = await m.getSettings(context.supabase, context.userId);
    return await g.gmailPreflight(context.userId, s.sender_email);
  });

export const hunterKeyInfoFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin.from("hunter_keys").select("api_key").eq("user_id", context.userId).maybeSingle();
    return data ? { hasKey: true, last4: data.api_key.slice(-4) } : { hasKey: false, last4: null };
  });

export const saveHunterKeyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) => z.object({ apiKey: z.string().trim().min(10).max(200) }).parse(i))
  .handler(async ({ data, context }) => {
    const res = await fetch(`https://api.hunter.io/v2/account?api_key=${encodeURIComponent(data.apiKey)}`);
    const j = (await res.json().catch(() => ({}))) as { data?: { requests?: { searches?: { used: number; available: number } } } };
    if (!res.ok) throw new Error(`Hunter rejected this key (status ${res.status}). Check it's copied correctly.`);
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin
      .from("hunter_keys")
      .upsert({ user_id: context.userId, api_key: data.apiKey, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
    await supabaseAdmin.from("outreach_settings").update({ hunter_status: "ok", hunter_error: null }).eq("user_id", context.userId);
    // jobs held back by a key problem get another go
    await supabaseAdmin.from("jobs").update({ error: null }).eq("user_id", context.userId).eq("status", "new");
    const sr = j.data?.requests?.searches;
    return { searchesLeft: sr ? sr.available - sr.used : null };
  });

export const removeHunterKeyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await supabaseAdmin.from("hunter_keys").delete().eq("user_id", context.userId);
    await supabaseAdmin.from("outreach_settings").update({ hunter_status: "unknown", hunter_error: null }).eq("user_id", context.userId);
    return { ok: true };
  });

export const snovKeyInfoFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin.from("snov_keys").select("client_id").eq("user_id", context.userId).maybeSingle();
    return data ? { hasKey: true, last4: data.client_id.slice(-4) } : { hasKey: false, last4: null };
  });

export const saveSnovKeyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) =>
    z.object({ clientId: z.string().trim().min(6).max(200), clientSecret: z.string().trim().min(6).max(200) }).parse(i),
  )
  .handler(async ({ data, context }) => {
    const m = await import("@/lib/outreach.server");
    const token = await m.snovToken(data.clientId, data.clientSecret);
    if (!token) throw new Error("Snov.io rejected this User ID / Secret. Copy both again from Snov.io → Settings → API.");
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { error } = await supabaseAdmin.from("snov_keys").upsert({
      user_id: context.userId,
      client_id: data.clientId,
      client_secret: data.clientSecret,
      updated_at: new Date().toISOString(),
    });
    if (error) throw new Error(error.message);
    await supabaseAdmin.from("outreach_settings").update({ snov_status: "ok", snov_error: null }).eq("user_id", context.userId);
    await supabaseAdmin.from("jobs").update({ error: null }).eq("user_id", context.userId).eq("status", "new");
    return { ok: true };
  });

export const removeSnovKeyFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    await supabaseAdmin.from("snov_keys").delete().eq("user_id", context.userId);
    await supabaseAdmin.from("outreach_settings").update({ snov_status: "unknown", snov_error: null }).eq("user_id", context.userId);
    return { ok: true };
  });

export const findJobsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    const s = await m.getSettings(context.supabase, context.userId);
    const log: string[] = [];
    const added = await m.fetchDailyJobs(context.supabase, context.userId, s, log);
    return { added, log };
  });

export const snovBalanceFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data } = await supabaseAdmin.from("snov_keys").select("client_id, client_secret").eq("user_id", context.userId).maybeSingle();
    if (!data) return { balance: null as number | null };
    const m = await import("./outreach.server");
    const token = await m.snovToken(data.client_id, data.client_secret);
    if (!token) return { balance: null as number | null };
    const res = await fetch("https://api.snov.io/v1/get-balance", { headers: { Authorization: `Bearer ${token}` } });
    const j = (await res.json().catch(() => null)) as { data?: { balance?: string } } | null;
    const b = Number(j?.data?.balance);
    return { balance: Number.isFinite(b) ? b : null };
  });

/** Public origin for tracking links: APP_ORIGIN when set, else the request origin. */
async function reqOrigin() {
  const configured = process.env["APP_ORIGIN"]?.replace(/\/+$/, "");
  if (configured) return configured;
  const { getRequest } = await import("@tanstack/react-start/server");
  try { return new URL(getRequest().url).origin; } catch { return null; }
}

export const checkBouncesFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    return await m.checkBounces(context.supabase, context.userId);
  });

export const deleteContactFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((i: unknown) => z.object({ id: z.string().uuid() }).parse(i))
  .handler(async ({ data, context }) => {
    // Never delete a contact that was already emailed — sent rows are the send history.
    const { error } = await context.supabase.from("contacts").delete()
      .eq("id", data.id).eq("user_id", context.userId).is("sent_at", null);
    if (error) throw new Error(error.message);
    return { ok: true };
  });

export const deleteApprovedFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { count, error } = await context.supabase.from("contacts").delete({ count: "exact" })
      .eq("user_id", context.userId).eq("send_status", "approved").is("sent_at", null);
    if (error) throw new Error(error.message);
    return { deleted: count ?? 0 };
  });

export const gmailSenderInfoFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    return { email: await m.gmailSenderEmail(context.userId) };
  });

/**
 * Looks for public Greenhouse / Lever / Ashby job boards for companies you already track (jobs + HR lists).
 * Read-only probing; nothing is saved — the dashboard lets you add the ones you want.
 */
export const detectCareerBoardsFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const m = await import("./outreach.server");
    const counts = new Map<string, number>();
    const add = (c: string | null | undefined, n = 1) => { const k = (c ?? "").trim(); if (k) counts.set(k, (counts.get(k) ?? 0) + n); };
    const { data: jobs } = await context.supabase.from("jobs").select("company").order("created_at", { ascending: false }).limit(1000);
    for (const j of jobs ?? []) add(j.company);
    const { data: listed } = await context.supabase.from("internal_contacts").select("company").limit(2000);
    for (const l of listed ?? []) add(l.company, 3); // companies from your own HR lists matter more
    const s = await m.getSettings(context.supabase, context.userId);
    const companies = [...counts.entries()].filter(([c]) => !m.isOwnCompany(c, null, s.excluded_companies)).sort((a, b) => b[1] - a[1]).slice(0, 60).map(([c]) => c);
    const probe = async (url: string) => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { Accept: "application/json" } });
        if (!r.ok) { await r.body?.cancel(); return null; }
        return await r.json();
      } catch { return null; }
    };
    const found: Array<{ company: string; board: string; provider: string; openJobs: number; boardName?: string }> = [];
    for (let i = 0; i < companies.length; i += 8) {
      await Promise.all(companies.slice(i, i + 8).map(async (company) => {
        const slugs = [...new Set([m.companySlug(company), company.toLowerCase().replace(/[^a-z0-9]/g, "")])].filter((x) => x.length >= 2);
        for (const slug of slugs) {
          const gh = await probe(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`);
          if (gh?.jobs) { found.push({ company, board: `https://boards.greenhouse.io/${slug}`, provider: "Greenhouse", openJobs: gh.jobs.length }); return; }
          const lv = await probe(`https://api.lever.co/v0/postings/${slug}?mode=json`);
          if (Array.isArray(lv) && lv.length) { found.push({ company, board: `https://jobs.lever.co/${slug}`, provider: "Lever", openJobs: lv.length }); return; }
          const ab = await probe(`https://api.ashbyhq.com/posting-api/job-board/${slug}`);
          if (ab?.jobs) { found.push({ company, board: `https://jobs.ashbyhq.com/${slug}`, provider: "Ashby", openJobs: ab.jobs.length }); return; }
        }
      }));
    }
    return { checked: companies.length, found: found.sort((a, b) => b.openJobs - a.openJobs) };
  });
