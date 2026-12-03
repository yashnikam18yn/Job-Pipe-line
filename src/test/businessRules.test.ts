import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, type Call } from "./fakeSupabase";

let resolver: (c: Call) => { data?: unknown; error?: unknown; count?: number } = () => ({});
const admin = fakeSupabase((c) => resolver(c));
vi.mock("@/integrations/supabase/client.server", () => ({ supabaseAdmin: admin.client }));

const preflight = vi.fn();
const gmailFetch = vi.fn();
vi.mock("@/lib/gmailConnections.server", () => ({
  gmailPreflight: (...a: unknown[]) => preflight(...a),
  gmailFetch: (...a: unknown[]) => gmailFetch(...a),
  gmailProfileEmail: async () => "me@gmail.com",
}));

import {
  buildMime, companySlug, ContactSearchError, extractJob, heuristicExtract, isCompanyEmail, isExcludedContact, isOwnCompany, isWithin24h,
  hrInboxes, isPublicOrigin, looksBlocked, parseLinkedInCards, trackedHtml, processJob, resetAiCooldown, sendCountStart, sendGmail, sendPending, titleMatches, geminiJson,
} from "@/lib/outreach.server";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";
import { isAboveExperienceBand, isJobWithinExperiencePolicy, remainingQuota } from "@/lib/template";

const settings = {
  user_id: "u1", daily_limit: 100, contacts_per_job: 15, require_approval: true, sender_email: "me@gmail.com", attach_resume: false, resume_path: null,
  template_subject: "Hi {{company}}", template_body: "Hello {{first_name}}", linkedin_url: "", excluded_companies: ["Globex"], max_experience_years: 5,
  target_titles: ["HR", "Recruiter"], daily_reset_at: null,
} as never;

beforeEach(() => { admin.calls.length = 0; preflight.mockReset(); gmailFetch.mockReset(); resetAiCooldown(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("24-hour freshness and LinkedIn URLs", () => {
  it("drops postings older than a day", () => {
    expect(isWithin24h("Posted 5 hours ago")).toBe(true);
    expect(isWithin24h("2 days ago")).toBe(false);
    expect(isWithin24h("1 week ago")).toBe(false);
    expect(isWithin24h("30+ days ago")).toBe(false);
  });
  it("normalizes regional LinkedIn hosts to www and strips tracking", () => {
    const html = `<li><a href="https://in.linkedin.com/jobs/view/x-123?trk=1"></a><h3 class="base-search-card__title">Java Dev</h3><h4 class="base-search-card__subtitle">Acme</h4><time>3 hours ago</time></li>`;
    expect(parseLinkedInCards(html)[0]?.url).toBe("https://www.linkedin.com/jobs/view/x-123");
  });
  it("treats a login wall as blocked but an empty page as end of results", () => {
    expect(looksBlocked("<html><body>Join LinkedIn authwall</body></html>")).toBe(true);
    expect(looksBlocked("")).toBe(false);
    expect(looksBlocked("<li>card</li>")).toBe(false);
  });
});

describe("experience policy", () => {
  it("honors the configurable cap", () => {
    expect(isAboveExperienceBand("Java Developer", "4+ years", 5)).toBe(false);
    expect(isAboveExperienceBand("Java Developer", "6+ years", 5)).toBe(true);
    expect(isAboveExperienceBand("Java Developer", "6+ years", 7)).toBe(false);
    expect(isAboveExperienceBand("Staff Engineer", "", 10)).toBe(true);
  });
  it("lets manual jobs bypass the band", () => {
    expect(isJobWithinExperiencePolicy("manual", "Principal Architect", "12 years", 5)).toBe(true);
    expect(isJobWithinExperiencePolicy("linkedin", "Principal Architect", "12 years", 5)).toBe(false);
  });
});

describe("employer exclusion", () => {
  it.each(["Dassault Systèmes", "3DS.com", "3DEXPERIENCE Works", "SOLIDWORKS", "CATIA", "BIOVIA", "SIMULIA", "Medidata Solutions", "ENOVIA"])("excludes %s", (c) => {
    expect(isOwnCompany(c)).toBe(true);
  });
  it("also excludes user-listed companies and their contacts", () => {
    expect(isOwnCompany("Globex Corp", null, ["globex"])).toBe(true);
    expect(isOwnCompany("Initech", null, ["globex"])).toBe(false);
    expect(isExcludedContact({ company: "Someone", email: "hr@3ds.com" })).toBe(true);
  });
});

describe("contact helpers", () => {
  it("only accepts addresses on the company domain", () => {
    expect(isCompanyEmail("a@acme.com", "acme.com")).toBe(true);
    expect(isCompanyEmail("a@in.acme.com", "www.acme.com")).toBe(true);
    expect(isCompanyEmail("a@gmail.com", "acme.com")).toBe(false);
  });
  it("matches HR / recruiter / SDE2 titles", () => {
    expect(titleMatches("Talent Acquisition Partner", ["Recruiter"])).toBe(true);
    expect(titleMatches("SDE II", ["SDE 2"])).toBe(true);
    expect(titleMatches("Designer", ["HR"])).toBe(false);
  });
});

describe("optional AI extraction", () => {
  it("falls back silently when GEMINI_API_KEY is missing", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ Answer: [] })));
    const r = await extractJob("Java Developer at Acme Corp\nGreat role", null, {});
    expect(r.title).toBe("Java Developer");
    expect(r.company).toBe("Acme Corp");
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("generativelanguage"))).toBe(false);
  });
  it("returns null (never throws) when Gemini is rate limited, invalid or down", async () => {
    for (const status of [429, 401, 500]) {
      resetAiCooldown();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status }));
      expect(await geminiJson("x", { GEMINI_API_KEY: "k" })).toBeNull();
      vi.restoreAllMocks();
    }
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network"));
    resetAiCooldown();
    expect(await geminiJson("x", { GEMINI_API_KEY: "k" })).toBeNull();
  });
  it("uses Gemini's answer when it works", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"title":"SDE 2","company":"Initech","domain":"initech.com","is_job":true}' }] } }] })));
    expect(await geminiJson<{ company: string }>("x", { GEMINI_API_KEY: "k" })).toMatchObject({ company: "Initech" });
  });
  it("reads Company:/Role: fields heuristically", () => {
    expect(heuristicExtract("Company: Initech Pvt Ltd\nRole: Backend Engineer")).toMatchObject({ company: "Initech Pvt Ltd", title: "Backend Engineer" });
    expect(companySlug("Initech Technologies Pvt Ltd")).toBe("initech");
  });
});

describe("daily cap", () => {
  it("counts from the later of UTC midnight and the manual reset", () => {
    const day = new Date(); day.setUTCHours(0, 0, 0, 0);
    expect(sendCountStart({ daily_reset_at: null })).toBe(day.toISOString());
    const later = new Date(day.getTime() + 3_600_000).toISOString();
    expect(sendCountStart({ daily_reset_at: later })).toBe(later);
    expect(sendCountStart({ daily_reset_at: "2000-01-01T00:00:00.000Z" })).toBe(day.toISOString());
    expect(remainingQuota(100, 98)).toBe(2);
    expect(remainingQuota(100, 140)).toBe(0);
  });
});

describe("sending", () => {
  it("fails closed before claiming any contact when the Gmail preflight fails", async () => {
    const db = fakeSupabase((c) => {
      if (c.ops.some((o) => o.method === "select" && o.args[1])) return { count: 0 };
      if (c.table === "contacts") return { data: [{ id: "c1", email: "hr@acme.com", company: "Acme", name: "A", first_name: "A", custom_subject: null, custom_body: null, jobs: null }] };
      return {};
    });
    preflight.mockResolvedValue({ ok: false, email: "me@gmail.com", reason: "Sending paused — reconnect Gmail" });
    await expect(sendPending(db.client, "u1", settings)).rejects.toThrow(/Sending paused/);
    expect(db.calls.some((c) => c.ops.some((o) => o.method === "update"))).toBe(false);
    expect(gmailFetch).not.toHaveBeenCalled();
  });
  it("sends from the verified address, marks failures failed and never retries", async () => {
    const db = fakeSupabase((c) => {
      if (c.ops.some((o) => o.method === "select" && o.args[1])) return { count: 0 };
      if (c.ops.some((o) => o.method === "update")) return { data: [{ id: "c1" }] };
      if (c.table === "contacts") return { data: [{ id: "c1", email: "hr@acme.com", company: "Acme", name: "A", first_name: "A", custom_subject: null, custom_body: null, jobs: null }] };
      return {};
    });
    preflight.mockResolvedValue({ ok: true, email: "me@gmail.com" });
    gmailFetch.mockRejectedValue(new Error("Gmail 500"));
    expect(await sendPending(db.client, "u1", settings)).toBe(0);
    expect(gmailFetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(db.calls.flatMap((c) => c.ops))).toContain('"send_status":"failed"');
  });
  it("skips excluded companies instead of emailing them", async () => {
    const db = fakeSupabase((c) => {
      if (c.ops.some((o) => o.method === "select" && o.args[1])) return { count: 0 };
      if (c.table === "contacts" && !c.ops.some((o) => o.method === "update")) return { data: [{ id: "c9", email: "hr@globex.com", company: "Globex", name: "G", custom_subject: null, custom_body: null, jobs: null }] };
      return { data: [{ id: "c9" }] };
    });
    preflight.mockResolvedValue({ ok: true, email: "me@gmail.com" });
    expect(await sendPending(db.client, "u1", settings)).toBe(0);
    expect(gmailFetch).not.toHaveBeenCalled();
    expect(JSON.stringify(db.calls.flatMap((c) => c.ops))).toContain('"send_status":"skipped"');
  });
  it("sets the From header to the verified sender", () => {
    const raw = buildMime({ from: "me@gmail.com", to: "hr@acme.com", subject: "Hi", body: "Body" });
    const decoded = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(decoded.startsWith("From: me@gmail.com\r\nTo: hr@acme.com")).toBe(true);
  });
  it("sendGmail makes exactly one Gmail call", async () => {
    gmailFetch.mockResolvedValue({ id: "m1" });
    await sendGmail("u1", "me@gmail.com", "hr@acme.com", "s", "b");
    expect(gmailFetch).toHaveBeenCalledTimes(1);
    expect(gmailFetch.mock.calls[0]?.[0]).toBe("u1");
  });
});

describe("contact search failures are visible", () => {
  const noProviders = () => {
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    resolver = (c) => {
      if (c.table === "outreach_settings") return { data: { use_internal_emails: false, apollo_status: "invalid", apollo_error: "Apollo: insufficient credits (402)", snov_status: "unknown", hunter_status: "unknown" } };
      return { data: null };
    };
  };
  const jobDb = () => fakeSupabase((c) => (c.table === "jobs" && c.ops.some((o) => o.method === "single") ? { data: { id: "j1", company: "Acme", company_domain: "acme.com", url: "manual:1" } } : {}));
  it("throws a clear error instead of reporting 0 contacts when nothing at all can be found", async () => {
    noProviders();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ Answer: [] }))); // domain has no mail server
    const db = jobDb();
    await expect(processJob(db.client, "u1", "j1", settings)).rejects.toBeInstanceOf(ContactSearchError);
    const msg = JSON.stringify(db.calls.flatMap((c) => c.ops));
    expect(msg).toContain("Apollo: out of credits");
    expect(msg).toContain("no mail (MX) records");
    expect(msg).toContain('"status":"failed"');
  });
  it("falls back to the company's HR inboxes (likely) when no person can be found", async () => {
    noProviders();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ Answer: [{ data: "mx" }] })));
    const db = jobDb();
    expect(await processJob(db.client, "u1", "j1", settings)).toBe(3);
    const ops = JSON.stringify(db.calls.flatMap((c) => c.ops));
    expect(ops).toContain("careers@acme.com");
    expect(ops).toContain('"email_status":"guessed"');
    expect(ops).toContain('"status":"contacts_found"');
  });
});

describe("cron authentication", () => {
  const req = (auth?: string) => new Request("https://app.test/api/public/jobs/daily-run", { method: "POST", headers: auth ? { authorization: auth } : {} });
  it("requires CRON_SECRET on the server", async () => {
    expect((await authenticateCronRequest(req("Bearer x"), {}))?.status).toBe(500);
  });
  it("rejects missing or wrong secrets and accepts the current or previous one", async () => {
    const env = { CRON_SECRET: "current-secret", CRON_SECRET_PREVIOUS: "old-secret" };
    expect((await authenticateCronRequest(req(), env))?.status).toBe(401);
    expect((await authenticateCronRequest(req("Bearer nope"), env))?.status).toBe(401);
    expect(await authenticateCronRequest(req("Bearer current-secret"), env)).toBeNull();
    expect(await authenticateCronRequest(req("Bearer old-secret"), env)).toBeNull();
  });
});


describe("free HR inbox fallback", () => {
  it("uses inboxes seen at the domain first, then careers/hr/recruitment", () => {
    expect(hrInboxes("www.Acme.com", ["talent@acme.com", "john@acme.com", "hr@other.com"])).toEqual(["talent@acme.com", "careers@acme.com", "hr@acme.com"]);
    expect(hrInboxes("acme.in")).toEqual(["careers@acme.in", "hr@acme.in", "recruitment@acme.in"]);
  });
});


describe("no broken links in outgoing emails", () => {
  it("never adds the resume link or tracking pixel for localhost / private addresses", () => {
    for (const o of ["http://localhost:8080", "https://localhost:8080", "http://127.0.0.1:8080", "https://192.168.1.5", "http://myapp.com"]) {
      const html = trackedHtml("Hi", "c1", o, true);
      expect(html).not.toContain("View my resume");
      expect(html).not.toContain("/api/public/t/");
    }
  });
  it("adds them only on a public https address", () => {
    expect(isPublicOrigin("https://roleradar.example.com")).toBe(true);
    const html = trackedHtml("Hi", "c1", "https://roleradar.example.com", true);
    expect(html).toContain("https://roleradar.example.com/api/public/t/r/c1");
  });
});

describe("manual job extraction without AI", () => {
  it("uses the page heading, title and site name (Roche careers page)", () => {
    const text = "Page title: Java Full Stack Developer in Pune, Mahārāshtra, India | Information Technology at Roche\nSite: Roche\n\n**Important Notice:** Beware of Recruitment Scams!\n- [UX/UI Engineer Submission Data | Pharma R&D](https://x)\n# Java Full Stack Developer\nLocation Pune";
    expect(heuristicExtract(text, "https://careers.roche.com/global/en/job/ROCH123/Java-Full-Stack-Developer?utm_source=linkedin"))
      .toMatchObject({ title: "Java Full Stack Developer", company: "Roche", domain: "roche.com" });
  });
  it("reads the company from a job-board link, not from a dash in the title", () => {
    expect(heuristicExtract("# Software Engineer - Core Java, AI\nIndia - Pune", "https://job-boards.eu.greenhouse.io/nice/jobs/5044592101"))
      .toMatchObject({ title: "Software Engineer - Core Java, AI", company: "Nice" });
  });
  it("falls back to the job title in the link", () => {
    expect(heuristicExtract("Apply now", "https://careers.acme.com/job/123/Java-Backend-Developer").title).toBe("Java Backend Developer");
  });
});
