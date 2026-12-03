import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { searchEachKeyword } from "./jobKeywords";
import { fetchSearchText, SearchRequestError } from "./searchRetry";
import { containsEmailAddress, isAboveExperienceBand, isExcludedCompany, isJobWithinExperiencePolicy, parsePostedAt, remainingQuota, renderTemplate, sendableStatuses, timeAgo } from "./template";

type DB = SupabaseClient<Database>;
type Settings = Database["public"]["Tables"]["outreach_settings"]["Row"];

/* ---------- Firecrawl (direct REST API) ---------- */
const FIRECRAWL = "https://api.firecrawl.dev";

export class FirecrawlError extends Error {
  constructor(public status: number | null, message: string) { super(message); }
}

function firecrawlKey() {
  const key = process.env["FIRECRAWL_API_KEY"];
  if (!key) throw new FirecrawlError(null, "FIRECRAWL_API_KEY is not set on the server — Naukri search, LinkedIn backup search and people search are unavailable.");
  return key;
}

export function firecrawlMessage(status: number, body: string) {
  if (status === 402) return "Firecrawl is out of credits (402) — top up or wait for the monthly reset.";
  if (status === 401 || status === 403) return `Firecrawl rejected the API key (${status}). Check FIRECRAWL_API_KEY.`;
  if (status === 429) return "Firecrawl rate limit reached (429) — retry in a minute.";
  return `Firecrawl ${status}: ${body.slice(0, 200)}`;
}

/** Single (non-retried) Firecrawl call. */
export async function firecrawl(path: string, json: unknown): Promise<any> {
  const res = await fetch(`${FIRECRAWL}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${firecrawlKey()}`, "Content-Type": "application/json" },
    body: JSON.stringify(json),
  });
  const text = await res.text();
  if (!res.ok) throw new FirecrawlError(res.status, firecrawlMessage(res.status, text));
  return text ? JSON.parse(text) : {};
}

/** Read-only Firecrawl search with the shared bounded retry helper. */
async function firecrawlSearch(json: unknown, onRetry?: () => void): Promise<Array<{ url?: string; title?: string; description?: string }>> {
  let text: string;
  try {
    text = await fetchSearchText(`${FIRECRAWL}/v2/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${firecrawlKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify(json),
    }, onRetry);
  } catch (e) {
    if (e instanceof SearchRequestError && e.status) throw new FirecrawlError(e.status, firecrawlMessage(e.status, ""));
    throw e;
  }
  const r = JSON.parse(text);
  return r.data?.web ?? (Array.isArray(r.data) ? r.data : []);
}

/* ---------- Optional AI extraction (Google Gemini) with a non-AI fallback ---------- */
type Extracted = { title: string; company: string; domain: string | null; is_job: boolean };

let aiCooldownUntil = 0;
export function resetAiCooldown() { aiCooldownUntil = 0; }

/** Calls Gemini directly. Returns null (never throws) when the key is missing, invalid, expired, rate limited or failing. */
export async function geminiJson<T>(prompt: string, env: Record<string, string | undefined> = process.env): Promise<T | null> {
  const key = env["GEMINI_API_KEY"];
  if (!key || Date.now() < aiCooldownUntil) return null;
  const model = env["GEMINI_MODEL"] || "gemini-2.5-flash";
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0 },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      // Rate limited or bad key: stop calling Gemini for a while and use the fallback.
      if (res.status === 429) aiCooldownUntil = Date.now() + 5 * 60_000;
      else if ([400, 401, 403].includes(res.status)) aiCooldownUntil = Date.now() + 60 * 60_000;
      await res.body?.cancel();
      return null;
    }
    const data = await res.json();
    const content: string = data?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? "").join("") ?? "";
    if (!content.trim()) return null;
    return JSON.parse(content.replace(/^```json|```$/g, "").trim()) as T;
  } catch {
    return null;
  }
}

const PORTALS = /\b(linkedin|naukri|indeed|glassdoor|monster|foundit|instahyre|cutshort|wellfound|angel\.co|iimjobs|hirist|shine)\b/i;

/** Non-AI extraction. Order of trust: explicit fields, the page's main heading, the page title, the site name, the URL. */
export function heuristicExtract(text: string, url?: string | null): Extracted {
  const t = text.replace(/\r/g, "");
  const clean = (v: string | undefined | null) => (v ?? "").replace(/\*\*|__|`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  const field = (re: RegExp) => clean(t.match(re)?.[1]);
  const pageTitle = field(/^Page title:\s*(.+)$/im);
  const site = field(/^Site:\s*(.+)$/im);

  // Title
  let title = field(/^\s*(?:role|title|job title|position|designation)\s*[:\-–]\s*(.+)$/im);
  if (!title) title = clean(t.match(/^#\s+(.{3,120})$/m)?.[1]); // first markdown H1
  if (!title && pageTitle) title = clean(pageTitle.split(/\s+\|\s+|\s+in\s+(?=[A-Z])|\s+-\s+(?=[A-Z][a-z]+\s+(?:Careers|Jobs)\b)/)[0]);
  // "Role at Company" / "Role @ Company" only — a dash inside a title ("Engineer - Core Java") is not a company.
  const at = t.match(/^\s*#*\s*([^\n]{3,120}?)\s+(?:at|@)\s+([A-Z][^\n,|]{1,80}?)(?:\s*[,|(]|\s*$)/m);
  if (!title && at && !/^\s*[-*]\s*\[/.test(at[0])) title = clean(at[1]);
  if (!title && url) {
    // Slug like /Java-Full-Stack-Developer
    const slug = (() => { try { return new URL(url).pathname.split("/").filter(Boolean).pop() ?? ""; } catch { return ""; } })();
    if (/[a-z]+-[a-z]+/i.test(slug) && /engineer|developer|sde|programmer|analyst|consultant|architect|lead|manager/i.test(slug)) title = slug.replace(/[-_]+/g, " ");
  }
  if (!title) {
    title = t.split("\n").map((l) => l.trim()).filter((l) => !/^[-*]\s*\[/.test(l) && !/^!\[/.test(l))
      .map((l) => clean(l.replace(/^#+\s*/, "")))
      .find((l) => l.length > 3 && l.length < 120 && /engineer|developer|sde|programmer|architect|analyst|lead|manager|consultant/i.test(l)) ?? "";
  }

  // Company
  let company = field(/^\s*company\s*[:\-–]\s*(.+)$/im) || field(/^\s*(?:organi[sz]ation|employer|hiring company)\s*[:\-–]\s*(.+)$/im);
  if (!company && site && !PORTALS.test(site)) company = site;
  if (!company && pageTitle) {
    const m = pageTitle.match(/\bat\s+([A-Z][\w&.' -]{1,60})\s*$/);
    if (m && !PORTALS.test(m[1]!)) company = clean(m[1]);
  }
  let host = "";
  try { host = url ? new URL(url).hostname.replace(/^www\./, "").toLowerCase() : ""; } catch { /* not a URL */ }
  const careers = host.match(/^(?:careers|jobs|career)\.([^.]+)\./)?.[1] ?? host.match(/^([^.]+)\.(?:myworkdayjobs|greenhouse|lever|eightfold)\./)?.[1];
  if (!company && careers) company = careers.charAt(0).toUpperCase() + careers.slice(1);
  // Job-board links name the company in the path: job-boards.greenhouse.io/nice, jobs.lever.co/razorpay, jobs.ashbyhq.com/zepto
  if (!company && url) {
    const board = url.match(/(?:greenhouse\.io|lever\.co|ashbyhq\.com)\/([a-z0-9][a-z0-9_-]{1,40})(?:\/|$|\?)/i)?.[1];
    if (board && !/^(embed|jobs|job|v\d)$/i.test(board)) company = board.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  }
  if (!company && at && !PORTALS.test(at[2]!)) company = clean(at[2]);
  if (!company && host && !PORTALS.test(host) && !/greenhouse|lever|ashby|workday|eightfold|smartrecruiters|icims|taleo/.test(host)) {
    const base = host.split(".")[0]!;
    company = base.charAt(0).toUpperCase() + base.slice(1);
  }
  company = company.replace(/\s*\((?:www\.)?[a-z0-9.-]+\)\s*$/i, "").trim();

  // Domain: careers.roche.com -> roche.com; otherwise a domain in the text that matches the company.
  let domain: string | null = null;
  const careersHost = host.match(/^(?:careers|jobs|career)\.(.+)$/)?.[1];
  if (careersHost && company && careersHost.includes(companySlug(company).slice(0, 4))) domain = careersHost;
  if (!domain) {
    const inText = t.match(/\b(?:www\.)?([a-z0-9-]+\.(?:com|in|co\.in|io|ai|tech|net|org))\b/i)?.[1]?.toLowerCase();
    if (inText && company && inText.includes(companySlug(company).slice(0, 4))) domain = inText;
  }
  return { title, company, domain, is_job: !!(title || company) };
}

export function companySlug(company: string) {
  return company.toLowerCase()
    .replace(/&/g, "and")
    .replace(/\b(pvt|private|ltd|limited|inc|llc|llp|corp|corporation|co|company|technologies|technology|tech|services|solutions|systems|software|labs|india|global|group|the)\b\.?/g, " ")
    .replace(/[^a-z0-9]/g, "");
}

async function dnsHas(name: string, type: "MX" | "A"): Promise<boolean | null> {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    return Array.isArray(j?.Answer) && j.Answer.length > 0;
  } catch { return null; }
}

/** Best-effort company domain without AI: slug.com / slug.in / slug.co.in that has mail (MX) records. */
const domainCache = new Map<string, string | null>();
export async function guessCompanyDomain(company: string): Promise<string | null> {
  const slug = companySlug(company);
  if (slug.length < 2) return null;
  if (domainCache.has(slug)) return domainCache.get(slug)!;
  let found: string | null = null;
  for (const cand of [`${slug}.com`, `${slug}.in`, `${slug}.co.in`, `${slug}.io`]) {
    if (await dnsHas(cand, "MX")) { found = cand; break; }
  }
  domainCache.set(slug, found);
  return found;
}

/** AI when available, otherwise the heuristic. Never throws because of AI. */
export async function extractJob(text: string, url?: string | null, hint: { title?: string | undefined; company?: string | undefined } = {}): Promise<Extracted> {
  const ai = await geminiJson<Partial<Extracted>>(
    `From this job posting, return JSON {"title": job title, "company": hiring company name (not LinkedIn/Naukri), "domain": the company's main website domain like "acme.com" (best guess, or null), "is_job": true if this is a single job posting}.\nURL: ${url ?? "n/a"}\n\n${text.slice(0, 6000)}`,
  );
  const base = heuristicExtract(text, url);
  const title = hint.title || (typeof ai?.title === "string" && ai.title) || base.title;
  const company = hint.company || (typeof ai?.company === "string" && ai.company) || base.company;
  let domain = (typeof ai?.domain === "string" && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(ai.domain) ? ai.domain.toLowerCase().replace(/^www\./, "") : null) ?? base.domain;
  if (!domain && company) domain = await guessCompanyDomain(company);
  return { title, company, domain, is_job: ai?.is_job ?? base.is_job };
}

export async function scrapeUrl(url: string): Promise<string> {
  const r = await firecrawl("/v2/scrape", { url, formats: ["markdown"], onlyMainContent: true });
  const d = r.data ?? r;
  const md: string = d.markdown ?? "";
  // Keep the page's own title and site name: they name the job and company more reliably than body text.
  const head = [d.metadata?.ogTitle || d.metadata?.title ? `Page title: ${d.metadata.ogTitle || d.metadata.title}` : "", d.metadata?.ogSiteName ? `Site: ${d.metadata.ogSiteName}` : ""].filter(Boolean).join("\n");
  return md ? (head ? `${head}\n\n${md}` : md) : "";
}

/** Firecrawl refuses some sites (e.g. LinkedIn 403). Fall back to a plain fetch. */
export async function directFetch(url: string): Promise<string> {
  // A LinkedIn search-results link with currentJobId points at one job — resolve it to the job page.
  const m = url.match(/currentJobId=(\d+)/);
  if (m) url = `https://www.linkedin.com/jobs/view/${m[1]}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept-Language": "en-US,en;q=0.9" },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`Could not read the page (${res.status})`);
  return (await res.text())
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

export type FoundJob = { url: string; title?: string | undefined; company?: string | undefined; location?: string | undefined; description?: string | undefined; posted_at?: string | undefined; source?: string | undefined };

/** Parses LinkedIn's public job-search cards (same listings you see on linkedin.com/jobs). */
export function parseLinkedInCards(html: string): FoundJob[] {
  const clean = (s?: string) => (s ?? "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
  const out: FoundJob[] = [];
  for (const card of html.split("<li>").slice(1)) {
    const url = card.match(/href="(https:\/\/[a-z]{2,3}\.linkedin\.com\/jobs\/view\/[^"?]+)/)?.[1];
    if (!url) continue;
    const title = clean(card.match(/base-search-card__title">([\s\S]*?)<\/h3>/)?.[1]);
    const company = clean(card.match(/base-search-card__subtitle">([\s\S]*?)<\/h4>/)?.[1]);
    const location = clean(card.match(/job-search-card__location">([\s\S]*?)<\/span>/)?.[1]);
    const ago = clean(card.match(/<time[^>]*>([\s\S]*?)<\/time>/)?.[1]);
    if (!title || !company || !isWithin24h(ago)) continue;
    const posted = parsePostedAt(ago) ?? parsePostedAt(card.match(/<time[^>]*datetime="([^"]+)"/)?.[1]);
    out.push({ url: url.replace(/^https:\/\/[a-z]{2,3}\./, "https://www."), title, company, location, posted_at: posted ?? undefined, description: `${title} at ${company}, ${location}. Posted ${ago}.` });
  }
  return out;
}

/** LinkedIn's guest endpoint returns bare <li> cards; a login wall / captcha page means we were blocked. */
export function looksBlocked(html: string): boolean {
  if (!html.trim()) return false; // an empty page is just "no more results"
  return !/<li[\s>]/i.test(html) && /authwall|captcha|challenge|sign in|join linkedin|security verification|<html/i.test(html);
}

export async function linkedinJobs(keywords: string, location: string, pages = 3, warnings: string[] = [], state: { limited?: boolean; blocked?: boolean } = {}): Promise<FoundJob[]> {
  const all: FoundJob[] = [];
  if (state.limited) {
    warnings.push(`LinkedIn search for “${keywords}” deferred because LinkedIn requested a cooldown; retry later. Naukri continues.`);
    return all;
  }
  for (let p = 0; p < pages; p++) {
    const u = new URL("https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search");
    u.search = new URLSearchParams({ keywords, location, f_TPR: "r86400", sortBy: "DD", start: String(p * 10) }).toString();
    let html: string;
    try {
      let retried = false;
      html = await fetchSearchText(u, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36", "Accept-Language": "en-US,en;q=0.9" } }, () => { retried = true; });
      if (retried) warnings.push(`LinkedIn recovered after automatic retry for “${keywords}” (page ${p + 1}).`);
    } catch (e) {
      console.error("linkedin jobs", keywords, e);
      const limited = e instanceof SearchRequestError && e.status === 429;
      if (limited) state.limited = true;
      else if (p === 0) state.blocked = true;
      warnings.push(limited
        ? `LinkedIn temporarily limited requests for “${keywords}” after ${e instanceof SearchRequestError ? e.attempts : 1} attempt(s); partial results kept. Retry later.`
        : `LinkedIn could not finish the search for “${keywords}” after automatic retries (${e instanceof SearchRequestError && e.status ? `status ${e.status}` : "connection failed"}); partial results kept.`);
      break;
    }
    if (looksBlocked(html)) {
      if (p === 0) state.blocked = true;
      warnings.push(`LinkedIn returned an unreadable/blocked page for “${keywords}”.`);
      break;
    }
    const batch = parseLinkedInCards(html);
    if (!batch.length) break;
    all.push(...batch);
  }
  return all;
}

/** Backup when LinkedIn blocks this server: search LinkedIn job pages through Firecrawl (last 24 h). */
export async function linkedinBackupJobs(keywords: string, location: string, warnings: string[] = []): Promise<FoundJob[]> {
  try {
    let retried = false;
    const list = await firecrawlSearch({ query: `site:linkedin.com/jobs/view "${keywords}" ${location}`, limit: 15, tbs: "qdr:d" }, () => { retried = true; });
    if (retried) warnings.push(`LinkedIn backup search recovered after automatic retry for “${keywords}”.`);
    const out: FoundJob[] = [];
    const seen = new Set<string>();
    for (const x of list) {
      const m = x.url?.match(/linkedin\.com\/jobs\/view\/(?:[^?#\s]*?-)?(\d{6,})/);
      if (!m) continue;
      const url = `https://www.linkedin.com/jobs/view/${m[1]}`;
      if (seen.has(url) || !isWithin24h(`${x.title ?? ""} ${x.description ?? ""}`)) continue;
      seen.add(url);
      // Titles look like "Acme hiring Java Developer in Pune, India | LinkedIn"
      const t = (x.title ?? "").replace(/\s*\|\s*LinkedIn.*$/i, "");
      const hiring = t.match(/^(.+?)\s+hiring\s+(.+?)(?:\s+in\s+.+)?$/i);
      out.push({ url, title: hiring?.[2] ?? t, company: hiring?.[1], description: x.description ?? undefined, posted_at: parsePostedAt(x.description ?? "") ?? undefined });
    }
    warnings.push(`LinkedIn blocked direct search for “${keywords}” — used Firecrawl backup (${out.length} listings).`);
    return out;
  } catch (e) {
    warnings.push(`LinkedIn is blocked and the Firecrawl backup failed for “${keywords}”: ${(e as Error).message}`);
    return [];
  }
}

export async function naukriJobs(keywords: string, location: string, warnings: string[] = []): Promise<FoundJob[]> {
  try {
    let retried = false;
    const list = (await firecrawlSearch({ query: `${keywords} ${location} site:naukri.com/job-listings`, limit: 8, tbs: "qdr:d" }, () => { retried = true; })) as FoundJob[];
    if (retried) warnings.push(`Naukri recovered after automatic retry for “${keywords}”.`);
    return list
      .filter((x) => x.url && isWithin24h(`${x.title ?? ""} ${x.description ?? ""}`))
      .map((x) => ({ ...x, title: x.title?.replace(/\s*-\s*Naukri\.com\s*$/i, ""), posted_at: parsePostedAt(`${x.title ?? ""} ${x.description ?? ""}`, new Date(), false) ?? undefined }));
  } catch (e) {
    console.error("naukri search", e);
    const detail = e instanceof FirecrawlError ? e.message : "temporary failure";
    warnings.push(`Naukri could not complete the search for “${keywords}” (${detail}); LinkedIn results are kept.`);
    return [];
  }
}

/** Jobs from company career sites (Greenhouse / Lever / Ashby / Workday). Read-only, retried, never silent. */
export async function careerBoardJobs(boardsRaw: readonly string[], keywords: string, location: string, warnings: string[] = []): Promise<FoundJob[]> {
  const { parseBoard, boardApi, parseBoardJobs, filterBoardJobs } = await import("./careerBoards");
  const { parseJobKeywords } = await import("./jobKeywords");
  const words = parseJobKeywords(keywords);
  const out: FoundJob[] = [];
  let checked = 0;
  for (const raw of boardsRaw) {
    const b = parseBoard(raw);
    if (!b) { warnings.push(`Career site not recognised: “${raw}” (supported: Greenhouse, Lever, Ashby, Workday).`); continue; }
    try {
      let all: Awaited<ReturnType<typeof parseBoardJobs>> = [];
      if (b.provider === "workday") {
        // Workday only returns the top results, so search each keyword.
        for (const w of words) {
          const api = boardApi(b);
          const body = JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: w });
          all.push(...parseBoardJobs(b, JSON.parse(await fetchSearchText(api.url, { ...api.init, body }))));
        }
      } else {
        const api = boardApi(b);
        let company: string | undefined;
        if (b.provider === "greenhouse") {
          company = await fetchSearchText(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(b.token)}`, {}).then((t) => JSON.parse(t).name as string | undefined).catch(() => undefined);
        }
        all = parseBoardJobs(b, JSON.parse(await fetchSearchText(api.url, api.init ?? {})), company);
      }
      checked++;
      for (const j of filterBoardJobs(all, words, location)) {
        out.push({ url: j.url, title: j.title, company: j.company, location: j.location, posted_at: j.postedAt ?? undefined, source: "careers",
          description: `${j.title} at ${j.company}, ${j.location}. ${j.description ?? ""}`.trim() });
      }
    } catch (e) {
      const status = e instanceof SearchRequestError ? e.status : null;
      warnings.push(status === 404 ? `Career site “${raw}” was not found (404) — check the link.` : `Career site “${raw}” could not be read${status ? ` (${status})` : ""}; other sources kept.`);
    }
  }
  if (boardsRaw.length) warnings.unshift(`Company career sites: checked ${checked}/${boardsRaw.length}, ${out.length} fresh matching jobs.`);
  return out;
}

export async function searchJobs(keywords: string, location: string, warnings: string[] = [], onBatch?: (fresh: FoundJob[]) => Promise<void>) {
  const linkedinState: { limited?: boolean; blocked?: boolean } = {};
  return searchEachKeyword(keywords, async (keyword) => {
    const [li, nk] = await Promise.all([
      linkedinJobs(keyword, location, 3, warnings, linkedinState).then(async (jobs) => {
        if (jobs.length || !(linkedinState.blocked || linkedinState.limited)) return jobs;
        return linkedinBackupJobs(keyword, location, warnings);
      }),
      naukriJobs(keyword, location, warnings),
    ]);
    return [...li, ...nk];
  }, 1, onBatch);
}

/** Drops postings that say they are older than a day ("2 days ago", "1 week ago", "30+ days ago"). */
export function isWithin24h(text: string): boolean {
  const t = text.toLowerCase();
  if (/\b(week|weeks|month|months|year|years)\s+ago\b/.test(t)) return false;
  if (/30\+\s*days/.test(t)) return false;
  const m = t.match(/(\d+)\s*days?\s+ago/);
  if (m && Number(m[1]) >= 2) return false;
  return true;
}

/* ---------- Apollo ---------- */
type ApolloMatch = {
  id: string;
  name?: string;
  first_name?: string;
  title?: string;
  email?: string;
  email_status?: string;
  linkedin_url?: string;
  organization?: { name?: string };
};

export class ApolloKeyError extends Error {}

async function adminDb() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

async function setApolloStatus(userId: string, status: "ok" | "invalid", error: string | null) {
  const admin = await adminDb();
  await admin
    .from("outreach_settings")
    .update({ apollo_status: status, apollo_error: error, apollo_checked_at: new Date().toISOString() })
    .eq("user_id", userId);
}

export class ApolloNoKey extends Error {}

/** Uses the user's own pasted Apollo key (stored server-side in apollo_keys). */
export async function apollo(userId: string, path: string, json?: unknown) {
  const admin = await adminDb();
  const { data: own } = await admin.from("apollo_keys").select("api_key").eq("user_id", userId).maybeSingle();
  if (!own?.api_key) throw new ApolloNoKey("No Apollo key saved");
  const res = await fetch(`https://api.apollo.io${path}`, {
    method: "POST",
    headers: { "X-Api-Key": own.api_key, "Content-Type": "application/json", "Cache-Control": "no-cache" },
    body: json !== undefined ? JSON.stringify(json) : null,
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = j.error_details?.message ? `${j.error ?? ""} ${j.error_details.message}`.trim() : (j.error ?? j.message ?? msg);
    } catch {}
    if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 422 && /api key/i.test(msg)) {
      const reason =
        res.status === 401
          ? "Apollo API key is expired or invalid. Paste a new key in Search & template."
          : res.status === 402
            ? `Apollo: insufficient credits (402). ${msg}`.trim()
            : `Apollo refused access: ${msg}`;
      await setApolloStatus(userId, "invalid", reason);
      throw new ApolloKeyError(reason);
    }
    throw new Error(`Apollo ${res.status}: ${msg}`);
  }
  await setApolloStatus(userId, "ok", null);
  return text ? JSON.parse(text) : {};
}

export async function findContacts(userId: string, domain: string, titles: string[], max: number): Promise<ApolloMatch[]> {
  const qs = new URLSearchParams({ per_page: String(Math.min(25, max * 3)), page: "1" });
  qs.append("q_organization_domains_list[]", domain);
  titles.forEach((t) => qs.append("person_titles[]", t));
  const search = await apollo(userId, `/api/v1/mixed_people/api_search?${qs}`);
  const people: Array<{ id: string; has_email?: boolean }> = search.people ?? [];
  const ids = people.filter((p) => p.has_email !== false).slice(0, Math.min(10, max * 2)).map((p) => p.id);
  if (!ids.length) return [];
  const enrich = await apollo(userId, "/api/v1/people/bulk_match", {
    details: ids.map((id) => ({ id })),
    reveal_personal_emails: false,
  });
  const matches: ApolloMatch[] = (enrich.matches ?? []).filter(Boolean);
  // Only keep verified work emails
  return matches.filter((m) => m.email && m.email_status === "verified").slice(0, max);
}

/* ---------- Gmail ---------- */
const b64 = (s: string) =>
  btoa(Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join(""));
const hdr = (v: string) => (/^[\x00-\x7F]*$/.test(v) ? v : `=?UTF-8?B?${b64(v)}?=`);

export type Attachment = { filename: string; mime: string; data: Uint8Array };

function bytesToB64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function htmlEscape(t: string) {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** True only for an address recruiters can actually open (https, not localhost / a private network). */
export function isPublicOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:") return false;
    const h = u.hostname.toLowerCase();
    return !(h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".test") || h === "[::1]"
      || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h));
  } catch { return false; }
}

/**
 * Plain-text body + HTML twin. Only when the app runs on a public https address does the HTML get an open pixel and a
 * tracked "View my resume" link — a localhost link in a recruiter's inbox would be broken (the resume is attached anyway).
 */
export function trackedHtml(body: string, contactId: string | null, origin: string | null, hasResume: boolean) {
  let html = `<div style="font-family:Arial,sans-serif;font-size:14px">${htmlEscape(body).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>').replace(/\n/g, "<br>")}`;
  if (origin && contactId && isPublicOrigin(origin)) {
    if (hasResume) html += `<p style="margin-top:12px"><a href="${origin}/api/public/t/r/${contactId}">View my resume</a></p>`;
    html += `<img src="${origin}/api/public/t/o/${contactId}" width="1" height="1" alt="">`;
  }
  return html + "</div>";
}

async function gmailLib() {
  return import("./gmailConnections.server");
}

/** The signed-in user's own connected Gmail address (read-only profile call). */
export async function gmailSenderEmail(userId: string): Promise<string> {
  return (await gmailLib()).gmailProfileEmail(userId);
}

/** Fails closed (throws) unless profile, gmail.send scope and saved sender all check out. Returns the verified address. */
export async function requireGmailPreflight(userId: string, preferredSender: string | null | undefined): Promise<string> {
  const p = await (await gmailLib()).gmailPreflight(userId, preferredSender);
  if (!p.ok) throw new Error(p.reason);
  return p.email;
}

/** Builds the RFC 2822 message (base64url) with From set to the verified sender. */
export function buildMime(o: { from: string; to: string; subject: string; body: string; attachment?: Attachment | null; html?: string | null }) {
  const { from, to, subject, body, attachment, html } = o;
  let mime: string;
  const textPart = (b: string) => html
    ? (() => {
        const alt = `a_${crypto.randomUUID()}`;
        return [
          `Content-Type: multipart/alternative; boundary="${alt}"`, "",
          `--${alt}`, 'Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", b64(b).replace(/.{76}/g, "$&\r\n"),
          `--${alt}`, 'Content-Type: text/html; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", b64(html).replace(/.{76}/g, "$&\r\n"),
          `--${alt}--`,
        ].join("\r\n");
      })()
    : ['Content-Type: text/plain; charset="UTF-8"', "Content-Transfer-Encoding: base64", "", b64(b).replace(/.{76}/g, "$&\r\n")].join("\r\n");
  if (attachment) {
    const boundary = `b_${crypto.randomUUID()}`;
    const fileB64 = bytesToB64(attachment.data).replace(/.{76}/g, "$&\r\n");
    mime = [
      `To: ${to}`,
      `Subject: ${hdr(subject)}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      textPart(body),
      `--${boundary}`,
      `Content-Type: ${attachment.mime}; name="${attachment.filename}"`,
      `Content-Disposition: attachment; filename="${attachment.filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      fileB64,
      `--${boundary}--`,
    ].join("\r\n");
  } else {
    mime = [`To: ${to}`, `Subject: ${hdr(subject)}`, "MIME-Version: 1.0", textPart(body)].join("\r\n");
  }
  return b64(`From: ${from}\r\n${mime}`)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Sends one email from the user's own Gmail. `verifiedSender` must come from requireGmailPreflight.
 * Never retried — a failed send is recorded as failed, not re-sent.
 */
export async function sendGmail(userId: string, verifiedSender: string, to: string, subject: string, body: string, attachment?: Attachment | null, html?: string | null): Promise<{ id?: string }> {
  const raw = buildMime({ from: verifiedSender, to, subject, body, attachment: attachment ?? null, html: html ?? null });
  return await (await gmailLib()).gmailFetch(userId, "/messages/send", { method: "POST", body: JSON.stringify({ raw }) });
}

/** Reads Gmail bounce notices (mailer-daemon) and marks matching sent contacts as bounced. */
export async function checkBounces(db: DB, userId: string) {
  const { data: sent } = await db.from("contacts").select("id, email, delivery_status").eq("user_id", userId).eq("send_status", "sent");
  const byEmail = new Map((sent ?? []).map((c) => [c.email.toLowerCase(), c]));
  if (!byEmail.size) return { checked: 0, bounced: 0 };
  const g = await gmailLib();
  const q = encodeURIComponent("(from:(mailer-daemon OR postmaster) OR subject:(undeliverable OR \"delivery status notification\" OR \"not delivered\")) newer_than:60d");
  const list = await g.gmailFetch(userId, `/messages?q=${q}&maxResults=100`, { method: "GET" });
  let bounced = 0;
  for (const m of (list.messages ?? []) as Array<{ id: string }>) {
    const msg = await g.gmailFetch(userId, `/messages/${m.id}?format=metadata&metadataHeaders=X-Failed-Recipients`, { method: "GET" });
    const failed = String((msg.payload?.headers ?? []).find((h: { name: string }) => /x-failed-recipients/i.test(h.name))?.value ?? "");
    // "Temporary problem… will retry" is not a bounce yet; only permanent failures count.
    if (/temporary problem|will retry/i.test(String(msg.snippet ?? ""))) continue;
    const hay = `${failed} ${msg.snippet ?? ""}`.toLowerCase();
    for (const [email, c] of byEmail) {
      if (c.delivery_status === "bounced" || !containsEmailAddress(hay, email)) continue;
      const reason = String(msg.snippet ?? "Address not found").replace(/&#39;/g, "'").replace(/&quot;/g, '"').slice(0, 300);
      await db.from("contacts").update({ delivery_status: "bounced", bounce_reason: reason }).eq("id", c.id);
      c.delivery_status = "bounced";
      bounced++;
    }
  }
  return { checked: (list.messages ?? []).length, bounced };
}

/* ---------- Pipeline steps ---------- */
export async function getSettings(db: DB, userId: string): Promise<Settings> {
  const { data } = await db.from("outreach_settings").select("*").eq("user_id", userId).maybeSingle();
  if (data) return data;
  const { data: created, error } = await db.from("outreach_settings").insert({ user_id: userId }).select("*").single();
  if (error) throw error;
  return created;
}

export function startOfDayUtc() {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  return d.toISOString();
}

/** Daily send count starts at UTC midnight, or later if you pressed "Reset today's limit". */
export function sendCountStart(s: { daily_reset_at?: string | null }) {
  const day = startOfDayUtc();
  return s.daily_reset_at && s.daily_reset_at > day ? s.daily_reset_at : day;
}

export async function addJob(db: DB, userId: string, input: { url?: string | undefined; text?: string | undefined }, source = "manual", s?: Settings) {
  let text = input.text ?? "";
  if (input.url && !text) {
    try {
      text = await scrapeUrl(input.url);
    } catch (e) {
      console.error("scrape failed", e);
    }
    if (!text.trim()) text = await directFetch(input.url);
  }
  if (!text.trim()) throw new Error("Could not read the job description");
  const ex = await extractJob(text, input.url);
  if (isOwnCompany(ex.company, ex.domain, s?.excluded_companies)) throw new Error(`${ex.company || "This company"} is your current employer or on your excluded list — it was not added`);
  if (!isJobWithinExperiencePolicy(source, ex.title, text, s?.max_experience_years ?? 5)) throw new Error("This looks like a lead or very senior role (above your experience cap) — it was not added");
  const { data, error } = await db
    .from("jobs")
    .upsert(
      {
        user_id: userId,
        url: input.url ?? `manual:${crypto.randomUUID()}`,
        title: ex.title ?? "",
        company: ex.company ?? "",
        company_domain: ex.domain,
        description: text.slice(0, 8000),
        source,
        posted_at: parsePostedAt(text),
      },
      { onConflict: "user_id,url", ignoreDuplicates: true },
    )
    .select("id")
    .maybeSingle();
  if (error) throw error;
  return data?.id ?? null;
}

export async function fetchDailyJobs(db: DB, userId: string, s: Settings, log: string[] = []) {
  const warnings: string[] = [];
  let added = 0, already = 0;
  // Save each keyword's jobs as soon as they are found so the dashboard can show them progressively.
  const results = await searchJobs(s.keywords, s.location, warnings, async (batch) => {
    const r = await saveFoundJobs(db, userId, batch, s);
    added += r.added; already += r.already;
  });
  const boards = await careerBoardJobs(s.career_boards ?? [], s.keywords, s.location, warnings);
  if (boards.length) {
    const r = await saveFoundJobs(db, userId, boards, s);
    added += r.added; already += r.already;
  }
  log.push(`Retrieved ${results.filter((r) => r.url.includes("linkedin.com")).length} LinkedIn, ${results.filter((r) => r.url.includes("naukri.com")).length} Naukri and ${boards.length} company career-site listings`);
  if (!results.length && !boards.length && warnings.length) log.push("No listings retrieved — see the warnings below (this is not a successful empty search).");
  log.push(...new Set(warnings));
  log.push(`${already} listings already saved`);
  return added;
}

async function saveFoundJobs(db: DB, userId: string, results: FoundJob[], s: Settings) {
  const have = new Set<string>();
  // Long LinkedIn URLs across many keywords can exceed the read request's URL limit.
  for (let offset = 0; offset < results.length; offset += 20) {
    const { data: existing, error } = await db.from("jobs").select("url").eq("user_id", userId)
      .in("url", results.slice(offset, offset + 20).map((r) => r.url));
    if (error) throw new Error(`Could not check previously saved jobs: ${error.message}`);
    for (const job of existing ?? []) if (job.url) have.add(job.url);
  }
  const fresh = results.filter((r) => !have.has(r.url));
  let added = 0;
  for (let i = 0; i < fresh.length; i += 6) {
    await Promise.all(
      fresh.slice(i, i + 6).map(async (r) => {
        try {
          // Cheap filters first, so AI / DNS lookups only run for jobs we keep.
          if (r.company && isOwnCompany(r.company, null, s.excluded_companies)) return;
          if (r.title && isAboveExperienceBand(r.title, `${r.title}. ${r.description ?? ""}`, s.max_experience_years)) return;
          const ex = await extractJob(`Company: ${r.company ?? ""}\nRole: ${r.title ?? ""}\n${r.description ?? ""}`, r.url, { title: r.title, company: r.company });
          const company = r.company || ex.company;
          if (!company || isOwnCompany(company, ex.domain, s.excluded_companies)) return;
          const title = r.title || ex.title || "";
          // SDE2 / up to max_experience_years (default 5) — lead and above-cap roles are never added.
          if (isAboveExperienceBand(title, `${title}. ${r.description ?? ""}`, s.max_experience_years)) return;
          const { error } = await db.from("jobs").insert({
            user_id: userId,
            url: r.url,
            title: r.title || ex.title || "",
            company,
            company_domain: ex.domain,
            description: r.description ?? null,
            source: r.source ?? (r.url.includes("naukri") ? "naukri" : "linkedin"),
            posted_at: r.posted_at ?? null,
          });
          if (!error) added++;
        } catch (e) {
          console.error("extract failed", r.url, e);
        }
      }),
    );
  }
  return { added, already: results.length - fresh.length };
}

/* ---------- Hunter.io (fallback, verified emails only) ---------- */
export class HunterKeyError extends Error {}

export function titleMatches(position: string | null | undefined, titles: string[]): boolean {
  if (!position) return false;
  const p = position.toLowerCase();
  return titles.some((t) => {
    const k = t.toLowerCase().trim();
    if (k === "hr") return /\b(hr|human resources|people)\b/.test(p);
    if (k === "recruiter") return /recruit|talent acquisition|talent partner|hiring/.test(p);
    if (k === "sde 2") return /\b(sde\s*-?\s*(2|ii)|software (development )?engineer\s*(2|ii))\b/.test(p);
    return p.includes(k);
  });
}

async function setHunterStatus(userId: string, status: "ok" | "invalid", error: string | null) {
  const admin = await adminDb();
  await admin.from("outreach_settings").update({ hunter_status: status, hunter_error: error }).eq("user_id", userId);
}

async function hunterGet(userId: string, key: string, path: string, params: Record<string, string>) {
  const qs = new URLSearchParams({ ...params, api_key: key });
  const res = await fetch(`https://api.hunter.io/v2${path}?${qs}`);
  const j = (await res.json().catch(() => ({}))) as { data?: any; errors?: Array<{ details?: string }> };
  if (!res.ok) {
    const msg = j.errors?.[0]?.details ?? `status ${res.status}`;
    if (res.status === 401 || res.status === 403 || res.status === 429) {
      const reason = res.status === 401 ? "Hunter key is invalid or expired. Paste a new one in Settings." : `Hunter: ${msg}`;
      await setHunterStatus(userId, "invalid", reason);
      throw new HunterKeyError(reason);
    }
    throw new Error(`Hunter ${res.status}: ${msg}`);
  }
  await setHunterStatus(userId, "ok", null);
  return j.data;
}

export async function hunterContacts(userId: string, domain: string, titles: string[], max: number) {
  const admin = await adminDb();
  const { data: row } = await admin.from("hunter_keys").select("api_key").eq("user_id", userId).maybeSingle();
  if (!row) return null; // no Hunter key saved
  const data = await hunterGet(userId, row.api_key, "/domain-search", { domain, limit: "10", type: "personal" });
  type HE = { value: string; first_name?: string; last_name?: string; position?: string; linkedin?: string; verification?: { status?: string } };
  const emails: HE[] = data?.emails ?? [];
  const matching = emails.filter((e) => titleMatches(e.position, titles));
  const out: ApolloMatch[] = [];
  for (const e of matching) {
    if (out.length >= max) break;
    let status = e.verification?.status;
    if (status !== "valid") {
      // verify it ourselves; only keep confirmed deliverable addresses
      try {
        const v = await hunterGet(userId, row.api_key, "/email-verifier", { email: e.value });
        status = v?.status;
      } catch (err) {
        if (err instanceof HunterKeyError) throw err;
        continue;
      }
    }
    if (status !== "valid") continue;
    out.push({
      id: `hunter:${e.value}`,
      name: [e.first_name, e.last_name].filter(Boolean).join(" "),
      first_name: e.first_name ?? undefined,
      title: e.position ?? undefined,
      email: e.value,
      email_status: "verified",
      linkedin_url: e.linkedin ?? undefined,
    } as ApolloMatch);
  }
  return out;
}

/* ---------- Snov.io (free, Gmail sign-up OK; verified company emails only) ---------- */
export class SnovKeyError extends Error {}

const FREE_MAIL = /@(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|aol|proton|protonmail|rediffmail|zoho|gmx|mail|yandex)\./i;

/** True only for an address on the company's own domain (or a subdomain of it), never a free mailbox. */
export function isCompanyEmail(email: string | null | undefined, domain: string): boolean {
  if (!email || !domain) return false;
  const e = email.trim().toLowerCase();
  if (FREE_MAIL.test(e)) return false;
  const host = e.split("@")[1];
  if (!host) return false;
  const d = domain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
  return host === d || host.endsWith(`.${d}`);
}

async function setSnovStatus(userId: string, status: "ok" | "invalid", error: string | null) {
  const admin = await adminDb();
  await admin.from("outreach_settings").update({ snov_status: status, snov_error: error }).eq("user_id", userId);
}

export async function snovToken(clientId: string, clientSecret: string): Promise<string | null> {
  const res = await fetch("https://api.snov.io/v1/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string };
  return res.ok && j.access_token ? j.access_token : null;
}


/** Real people at the company from public LinkedIn profiles (HR, recruiters, engineering managers). */
export function parsePeopleResults(
  list: Array<{ url?: string; title?: string; description?: string }>,
  company: string,
  titles: string[],
): Array<{ first_name: string; last_name: string; headline: string; linkedin_url: string }> {
  const key = company.toLowerCase().replace(/\b(pvt|private|ltd|limited|inc|llc|technologies|services|solutions|india)\b\.?/g, "").trim().split(/\s+/)[0] ?? "";
  const out: Array<{ first_name: string; last_name: string; headline: string; linkedin_url: string }> = [];
  for (const r of list) {
    if (!r.url?.includes("linkedin.com/in/") || !r.title) continue;
    const [namePart, ...rest] = r.title.replace(/\s*\|\s*LinkedIn.*$/i, "").split(/\s+[-–]\s+/);
    const headline = rest.join(" - ");
    const text = `${headline} ${r.description ?? ""}`.toLowerCase();
    if (key && !text.includes(key)) continue;
    if (!titleMatches(headline, titles) && !titleMatches(r.description, titles)) continue;
    const names = (namePart ?? "").replace(/[^\p{L}\s.'-]/gu, "").trim().split(/\s+/).filter((w) => w.replace(/\./g, "").length > 1);
    if (names.length < 2) continue;
    out.push({ first_name: names[0]!, last_name: names[names.length - 1]!, headline, linkedin_url: r.url });
  }
  return out;
}

async function linkedinPeople(company: string, titles: string[]) {
  const list = await firecrawlSearch({ query: `site:linkedin.com/in "${company}" ("talent acquisition" OR recruiter OR HR OR "engineering manager") India`, limit: 40 });
  return parsePeopleResults(list, company, titles);
}

export async function snovContacts(userId: string, domain: string, titles: string[], max: number, company = "") {
  const admin = await adminDb();
  const { data: row } = await admin.from("snov_keys").select("client_id, client_secret").eq("user_id", userId).maybeSingle();
  if (!row) return null;
  const token = await snovToken(row.client_id, row.client_secret);
  if (!token) {
    const reason = "Snov.io key is invalid or expired. Paste a new User ID + Secret in Settings.";
    await setSnovStatus(userId, "invalid", reason);
    throw new SnovKeyError(reason);
  }

  const h = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } as const;

  // Snov's new API is asynchronous: POST starts a task, GET polls until status != in_progress.
  const poll = async (url: string, tries = 14) => {
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const res = await fetch(url, { headers: h });
        const j = await res.json().catch(() => null);
        if (res.ok && j?.status && j.status !== "in_progress") return j;
      } catch { /* network hiccup; keep polling */ }
    }
    return null;
  };

  const post = async (url: string, body: unknown) => {
    const res = await fetch(url, { method: "POST", headers: h, body: JSON.stringify(body) });
    const j = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = j?.errors?.[0]?.title ?? j?.message ?? j?.error ?? `status ${res.status}`;
      if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429 || /credit|limit|balance|permission/i.test(String(msg))) {
        const reason = `Snov.io: ${msg}`;
        await setSnovStatus(userId, "invalid", reason);
        throw new SnovKeyError(reason);
      }
      throw new Error(`Snov.io ${res.status}: ${msg}`);
    }
    await setSnovStatus(userId, "ok", null);
    return j;
  };

  // 0. Best source: recruiters/HR found on public LinkedIn, then Snov finds their email by name.
  if (company) {
    try {
      const people = (await linkedinPeople(company, titles)).slice(0, Math.max(max * 2, 4));
      if (people.length) {
        const st = await post("https://api.snov.io/v2/emails-by-domain-by-name/start", {
          rows: people.map((p) => ({ first_name: p.first_name, last_name: p.last_name, domain })),
        });
        const t = (st?.data?.task_hash ?? st?.meta?.task_hash) as string | undefined;
        const res = t ? await poll(`https://api.snov.io/v2/emails-by-domain-by-name/result?task_hash=${t}`) : null;
        const found: ApolloMatch[] = [];
        (res?.data ?? []).forEach((row: { result?: Array<{ email?: string; smtp_status?: string }> }, i: number) => {
          const p = people[i];
          const hit = (row.result ?? []).find((e) => e.email && isCompanyEmail(e.email, domain) && (e.smtp_status === "valid" || e.smtp_status === "unknown"));
          if (!p || !hit?.email || found.length >= max) return;
          found.push({
            id: `snov:${hit.email}`,
            name: `${p.first_name} ${p.last_name}`,
            first_name: p.first_name,
            title: p.headline,
            email: hit.email.toLowerCase(),
            email_status: hit.smtp_status === "valid" ? "verified" : "catch-all",
            linkedin_url: p.linkedin_url,
          } as ApolloMatch);
        });
        if (found.length) return found;
      }
    } catch (e) {
      if (e instanceof SnovKeyError) throw e;
      console.error("linkedin people lookup", e);
    }
  }

  // 1. fallback: people Snov knows at the company (positions + LinkedIn pages)
  const pstart = await post("https://api.snov.io/v2/domain-search/prospects/start", { domain, limit: 50, lastId: 0 });
  const ptask = pstart?.meta?.task_hash as string | undefined;
  const presult = ptask ? await poll(`https://api.snov.io/v2/domain-search/prospects/result/${ptask}`) : null;
  type SP = { first_name?: string; last_name?: string; position?: string; source_page?: string; search_emails_start?: string };
  const prospects: SP[] = (presult?.data ?? []) as SP[];
  const selected = prospects.filter((p) => titleMatches(p.position, titles)).slice(0, max);

  // 2. reveal emails for the matching people, all in parallel
  const reveals = await Promise.all(
    selected.map(async (p) => {
      if (!p.search_emails_start) return null;
      try {
        const st = await post(p.search_emails_start, {});
        const t = st?.meta?.task_hash as string | undefined;
        const r = t ? await poll(`https://api.snov.io/v2/domain-search/prospects/search-emails/result/${t}`) : null;
        type RE = { email?: string; smtp_status?: string };
        return { p, emails: (r?.data?.emails ?? []) as RE[] };
      } catch (e) {
        if (e instanceof SnovKeyError) throw e;
        return null; // one failed reveal shouldn't sink the job
      }
    }),
  );

  // 3. keep only deliverable addresses: "valid" from the reveal, plus batch-verified "unknown" ones
  const valid = new Set<string>();
  const bad = new Set<string>();
  const unknown: string[] = [];
  for (const r of reveals) {
    for (const e of r?.emails ?? []) {
      if (!e.email) continue;
      const s = String(e.smtp_status ?? "").toLowerCase();
      if (s === "valid") valid.add(e.email);
      else if (s === "unknown") unknown.push(e.email);
    }
  }
  if (unknown.length) {
    try {
      const vs = await post("https://api.snov.io/v2/email-verification/start", { emails: unknown.slice(0, 10) });
      const vt = (vs?.data?.task_hash ?? vs?.meta?.task_hash) as string | undefined;
      if (vt) {
        const vr = await poll(`https://api.snov.io/v2/email-verification/result?task_hash=${vt}`);
        for (const item of (vr?.data ?? []) as Array<{ email?: string; result?: { smtp_status?: string } }>) {
          const st = item?.result?.smtp_status;
          if (!item?.email) continue;
          if (st === "valid") valid.add(item.email);
          else if (st && st !== "unknown") bad.add(item.email); // confirmed not deliverable
        }
      }
    } catch { /* verification is best-effort; "valid" reveals are already kept */ }
  }

  const out: ApolloMatch[] = [];
  for (const r of reveals) {
    for (const e of r?.emails ?? []) {
      if (out.length >= max) break;
      // keep confirmed addresses, plus catch-all ones Snov found for this real person (marked so you can judge in review)
      if (!e.email || bad.has(e.email) || out.some((o) => o.email === e.email!.toLowerCase())) continue;
      if (!isCompanyEmail(e.email, domain)) continue;
      const confirmed = valid.has(e.email);
      if (!confirmed && String(e.smtp_status ?? "").toLowerCase() !== "unknown") continue;
      const p = r!.p;
      out.push({
        id: `snov:${e.email}`,
        name: [p.first_name, p.last_name].filter(Boolean).join(" "),
        first_name: p.first_name ?? undefined,
        title: p.position ?? undefined,
        email: e.email.toLowerCase(),
        email_status: confirmed ? "verified" : "catch-all",
        linkedin_url: p.source_page?.includes("linkedin.com") ? p.source_page : undefined,
      } as ApolloMatch);
    }
  }
  return out;
}

/** Paid/verified providers only when their key is known to work; otherwise go straight to free likely emails (fast). */
/** Contacts from the user's uploaded HR lists (Internal data tab) for this company's domain. */
/** Main word of a company name ("Caterpillar Inc." -> "caterpillar") for matching lists whose email domain differs (cat.com). */
export function companyKey(company: string) {
  const w = company.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter((x) => x.length > 2 && !["the", "inc", "ltd", "llc", "pvt", "private", "limited", "india", "technologies", "solutions", "services", "group", "corp", "corporation"].includes(x));
  return w[0] ?? "";
}

async function internalContacts(userId: string, domain: string, company = "") {
  const admin = await adminDb();
  const d = domain.toLowerCase().replace(/^www\./, "");
  const k = companyKey(company);
  const filter = `domain.eq.${d},domain.like.%.${d}` + (k ? `,company.ilike.${k}%` : "");
  const { data } = await admin.from("internal_contacts").select("email, name, title, company, domain")
    .eq("user_id", userId).or(filter).limit(50);
  return data ?? [];
}

/** The email domain the company really uses, per the user's list (e.g. caterpillar.com jobs -> cat.com). */
function listMailDomain(listed: { domain: string }[], fallback: string) {
  const c: Record<string, number> = {};
  for (const l of listed) c[l.domain] = (c[l.domain] ?? 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
}

async function findContactsAny(userId: string, domain: string, titles: string[], max: number, company = "", extraPeople: PersonName[] = []) {
  const listed = await internalContacts(userId, domain, company).catch(() => []);
  domain = listMailDomain(listed, domain);
  const admin = await adminDb();
  const { data: st } = await admin.from("outreach_settings").select("use_internal_emails").eq("user_id", userId).maybeSingle();
  // By default list emails only teach the company's email format; they're emailed directly only when the user turns that on.
  if (!st?.use_internal_emails) return findContactsExternal(userId, domain, titles, max, company, listed.map((c) => c.email), extraPeople);
  const own: ApolloMatch[] = listed.slice(0, max).map((c) => ({
    id: `internal:${c.email}`, name: c.name ?? "", first_name: c.name?.split(" ")[0] ?? "", title: c.title ?? "From your HR list",
    email: c.email, email_status: "listed",
  }));
  if (own.length >= max) return { people: own, problems: [] as string[] };
  const rest = await findContactsExternal(userId, domain, titles, max - own.length, company, listed.map((c) => c.email), extraPeople);
  return { people: [...own, ...rest.people.filter((r) => !own.some((o) => o.email === r.email?.toLowerCase()))], problems: rest.problems };
}

/** Provider failures collected during one contact search, shown to the user instead of "0 contacts". */
export class ContactSearchError extends Error {}

/** Turns a provider's long error into one short, actionable line. */
export function shortProviderReason(name: string, msg: string | null | undefined): string {
  const m = (msg ?? "").toLowerCase();
  if (/not included in your free plan|free plan|upgrade your plan/.test(m)) return `${name}: free plan can't search people`;
  if (/402|credit|balance/.test(m)) return `${name}: out of credits`;
  if (/401|invalid|expired/.test(m)) return `${name}: key invalid or expired — paste a new key`;
  if (/firecrawl_api_key is not set/.test(m)) return "LinkedIn HR search: FIRECRAWL_API_KEY not set";
  if (/firecrawl/.test(m) && /402/.test(m)) return "LinkedIn HR search: Firecrawl out of credits";
  return `${name}: ${(msg ?? "failed").slice(0, 120)}`;
}

/** What to do when no source could produce names. */
export function contactSearchAdvice(problems: string[]): string {
  const p = problems.join(" ").toLowerCase();
  const tips: string[] = [];
  if (/firecrawl_api_key not set|firecrawl out of credits/.test(p)) tips.push("add a free Firecrawl key (firecrawl.dev) for LinkedIn HR names");
  if (!/hunter/.test(p)) tips.push("or add a free Hunter.io key (real, verified emails)");
  return tips.length ? ` Fix: ${tips.join(", ")}.` : "";
}

async function findContactsExternal(userId: string, domain: string, titles: string[], max: number, company: string, knownEmails: string[], extraPeople: PersonName[] = []) {
  const admin = await adminDb();
  const { data: st } = await admin.from("outreach_settings").select("apollo_status, apollo_error, snov_status, snov_error, hunter_status, hunter_error").eq("user_id", userId).maybeSingle();
  const problems: string[] = [];
  const tryProvider = async (name: string, status: string | null | undefined, lastError: string | null | undefined, fn: () => Promise<ApolloMatch[] | null>) => {
    if (status === "invalid") { // known broken (free plan / out of credits): skip, don't waste time
      problems.push(shortProviderReason(name, lastError ?? "key invalid or out of credits"));
      return null;
    }
    try { return await fn(); } catch (e) {
      if (e instanceof ApolloNoKey) return null;
      console.error("provider", name, e);
      problems.push(shortProviderReason(name, (e as Error).message));
      return null;
    }
  };
  const a = await tryProvider("Apollo", st?.apollo_status, st?.apollo_error, () => findContacts(userId, domain, titles, max));
  const af = (a ?? []).filter((c) => isCompanyEmail(c.email, domain));
  if (af.length) return { people: af, problems };
  const s = await tryProvider("Snov.io", st?.snov_status, st?.snov_error, () => snovContacts(userId, domain, titles, max, company));
  if (s?.length) return { people: s, problems };
  const h = await tryProvider("Hunter", st?.hunter_status, st?.hunter_error, () => hunterContacts(userId, domain, titles, max));
  const hf = (h ?? []).filter((c) => isCompanyEmail(c.email, domain));
  if (hf.length) return { people: hf, problems };
  // Free fallback: real HR/manager names from LinkedIn + the company's email format (learned from your list first).
  const g = await guessContacts(domain, titles, max, company, knownEmails, userId, extraPeople);
  problems.push(...g.problems);
  return { people: g.people, problems };
}

async function domainHasMail(domain: string) {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`, { headers: { accept: "application/dns-json" } });
    const j = await r.json();
    return Array.isArray(j?.Answer) && j.Answer.length > 0;
  } catch { return true; }
}

/** Past sends to this exact domain (name + delivery result) — used to learn the company's real email format. */
async function sentHistoryForDomain(userId: string, domain: string) {
  if (!userId) return [];
  const d = domain.toLowerCase().replace(/^www\./, "");
  const { data } = await (await adminDb()).from("contacts").select("email, name, first_name, send_status, delivery_status")
    .eq("user_id", userId).eq("send_status", "sent").ilike("email", `%@${d}`).limit(500);
  return data ?? [];
}

async function guessContacts(domain: string, titles: string[], max: number, company: string, knownEmails: string[] = [], userIdForGuess = "", extraPeople: PersonName[] = []): Promise<{ people: ApolloMatch[]; problems: string[] }> {
  const problems: string[] = [];
  if (!(await domainHasMail(domain))) return { people: [], problems: [`${domain} has no mail (MX) records, so no likely emails were built`] };
  const { buildEmail, chooseFormat, learnFormats } = await import("./emailGuess");
  const [people, examples] = await Promise.all([
    company
      ? linkedinPeople(company, titles).catch((e) => { problems.push(shortProviderReason("LinkedIn HR search", (e as Error).message)); return [] as Awaited<ReturnType<typeof linkedinPeople>>; })
      : Promise.resolve([] as Awaited<ReturnType<typeof linkedinPeople>>),
    firecrawlSearch({ query: `"@${domain}" email`, limit: 10 })
      .then((list) => JSON.stringify(list).match(new RegExp(`[a-z0-9._-]+@${domain.replace(/\./g, "\\.")}`, "gi")) ?? [])
      .catch(() => [] as string[]),
  ]);
  // Your own send history beats public examples: use the format that got through here, avoid ones that bounced.
  const history = await sentHistoryForDomain(userIdForGuess, domain);
  const choice = chooseFormat(learnFormats(history)[domain.toLowerCase()], [...knownEmails, ...examples], domain);
  const pattern = choice.pattern;
  const out: ApolloMatch[] = [];
  // HR people from the user's uploaded PDF list (names, no emails) come first — these work even when searches fail.
  const d = domain.toLowerCase().replace(/^www\./, "");
  const k = companyKey(company);
  const { data: listed } = await (await adminDb()).from("internal_people").select("name, title, linkedin_url")
    .eq("user_id", userIdForGuess).or(`domain.eq.${d},domain.like.%.${d}` + (k ? `,company.ilike.${k}%` : "")).limit(max);
  const listedPeople = (listed ?? []).map((p) => {
    const parts = p.name.trim().split(/\s+/);
    return { first_name: parts[0] ?? "", last_name: parts.length > 1 ? parts[parts.length - 1]! : "", headline: p.title ?? "HR (from your list)", linkedin_url: p.linkedin_url };
  }).filter((p) => p.first_name && p.last_name);
  // Recruiters who posted this company's jobs come first, then your uploaded HR names, then LinkedIn search.
  for (const p of [...extraPeople, ...listedPeople, ...people]) {
    if (out.length >= max) break;
    const email = buildEmail(pattern, p.first_name, p.last_name, domain);
    if (!email || out.some((o) => o.email === email)) continue;
    out.push({ id: `guess:${email}`, name: `${p.first_name} ${p.last_name}`, first_name: p.first_name, title: p.headline, email, email_status: "guessed", linkedin_url: p.linkedin_url } as ApolloMatch);
  }
  // Free last resort: the company's own HR inboxes on its real mail domain, so Find contacts never comes back empty.
  if (out.length < 3) {
    const bouncedBefore = new Set(history.filter((h) => h.delivery_status === "bounced").map((h) => h.email.toLowerCase()));
    for (const email of hrInboxes(domain, [...knownEmails, ...examples])) {
      if (out.length >= max) break;
      if (bouncedBefore.has(email) || out.some((o) => o.email === email)) continue;
      out.push({ id: `inbox:${email}`, name: "HR Team", first_name: "", title: "Company HR inbox (likely)", email, email_status: "guessed" } as ApolloMatch);
    }
  }
  return { people: out, problems };
}

/** Role inboxes HR teams commonly read. Ones already seen at this domain (your lists, public pages) come first. */
export function hrInboxes(domain: string, seenEmails: string[] = [], limit = 3): string[] {
  const d = domain.toLowerCase().replace(/^www\./, "");
  const role = /^(careers?|hr|recruit(ment|ing|er|ers)?|talent(acquisition)?|ta|jobs|hiring|people|hrd)$/;
  const seen = seenEmails.map((e) => e.toLowerCase()).filter((e) => e.endsWith(`@${d}`) && role.test(e.split("@")[0]!));
  const defaults = ["careers", "hr", "recruitment"].map((l) => `${l}@${d}`);
  return [...new Set([...seen, ...defaults])].slice(0, limit);
}

type PersonName = { first_name: string; last_name: string; headline: string; linkedin_url: string };

/**
 * Free, key-less real contacts: recruiters LinkedIn shows on public job pages ("Meet the hiring team").
 * Reads this job plus a few other LinkedIn jobs you have at the same company. Read-only; stops on rate limits.
 */
export async function jobPosters(db: DB, userId: string, job: { id: string; url: string | null; company: string; company_domain: string | null }, max = 5): Promise<PersonName[]> {
  const { parseJobPoster } = await import("./linkedinPoster");
  const urls = new Set<string>();
  if (job.url?.includes("linkedin.com/jobs/view")) urls.add(job.url);
  let q = db.from("jobs").select("url").eq("user_id", userId).like("url", "%linkedin.com/jobs/view%").neq("id", job.id).order("created_at", { ascending: false }).limit(max * 2);
  q = job.company_domain ? q.eq("company_domain", job.company_domain) : q.eq("company", job.company);
  const { data: others } = await q;
  for (const o of others ?? []) if (o.url && urls.size < max) urls.add(o.url);
  const out: PersonName[] = [];
  for (const url of urls) {
    try {
      const html = await fetchSearchText(url, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36", "Accept-Language": "en-US,en;q=0.9" } });
      const p = parseJobPoster(html);
      if (p && !out.some((x) => x.linkedin_url === p.linkedin_url)) out.push({ ...p, headline: "Hiring team — posted this job on LinkedIn" });
    } catch (e) {
      if (e instanceof SearchRequestError && e.status === 429) break; // LinkedIn asked us to slow down
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return out;
}

/** Never contact the current employer or an excluded company — by company name or email domain. */
export function isExcludedContact(c: { company?: string | null; email?: string | null }, excluded: readonly string[] = []) {
  return isOwnCompany(c.company, c.email?.split("@")[1] ?? null, excluded);
}

export async function processJob(db: DB, userId: string, jobId: string, s: Settings) {
  const { data: job } = await db.from("jobs").select("*").eq("id", jobId).eq("user_id", userId).single();
  if (!job) return 0;
  if (isOwnCompany(job.company, job.company_domain, s.excluded_companies)) {
    await db.from("jobs").update({ status: "failed", error: "Your current company or an excluded company — skipped" }).eq("id", jobId);
    return 0;
  }
  if (!job.company_domain) {
    await db.from("jobs").update({ status: "failed", error: "No company domain found" }).eq("id", jobId);
    return 0;
  }
  try {
    const posters = await jobPosters(db, userId, job).catch(() => [] as PersonName[]);
    const { people, problems } = await findContactsAny(userId, job.company_domain, s.target_titles, s.contacts_per_job, job.company, posters);
    const keep = people.filter((p) => p.email && !isExcludedContact({ company: p.organization?.name ?? job.company, email: p.email }, s.excluded_companies));
    if (!keep.length && problems.length) throw new ContactSearchError(`No HR names found for ${job.company} — ${[...new Set(problems)].join("; ")}.${contactSearchAdvice(problems)}`);
    let n = 0;
    for (const p of keep) {
      const { error } = await db.from("contacts").insert({
        user_id: userId,
        job_id: jobId,
        apollo_id: p.id,
        name: p.name ?? "",
        first_name: p.first_name ?? null,
        title: p.title ?? null,
        email: p.email!.toLowerCase(),
        email_status: p.email_status ?? null,
        linkedin_url: p.linkedin_url ?? null,
        company: p.organization?.name ?? job.company,
      });
      if (!error) n++; // duplicates (already contacted) are skipped by the unique key
    }
    await db.from("jobs").update({ status: n ? "contacts_found" : "no_contacts", error: problems.length ? `Partial: ${[...new Set(problems)].join("; ").slice(0, 480)}` : null }).eq("id", jobId);
    return n;
  } catch (e) {
    if (e instanceof ApolloKeyError || e instanceof SnovKeyError || e instanceof HunterKeyError) {
      // keep the job queued so it retries once the key is fixed
      await db.from("jobs").update({ status: "new", error: e.message }).eq("id", jobId);
      throw e;
    }
    await db.from("jobs").update({ status: "failed", error: String((e as Error).message).slice(0, 500) }).eq("id", jobId);
    throw e;
  }
}

type ContactWithJob = Database["public"]["Tables"]["contacts"]["Row"] & {
  jobs: { title: string; url: string | null; company: string } | null;
};

export function composeEmail(s: Settings, c: ContactWithJob) {
  const job = c.jobs;
  const vars = {
    first_name: c.first_name ?? c.name.split(" ")[0],
    name: c.name,
    company: c.company ?? job?.company,
    job_title: job?.title,
    job_url: job?.url?.startsWith("manual:") ? "" : job?.url,
    contact_title: c.title,
    linkedin: s.linkedin_url,
  };
  return {
    subject: c.custom_subject ?? renderTemplate(s.template_subject, vars),
    body: c.custom_body ?? renderTemplate(s.template_body, vars),
  };
}

export async function loadResume(s: Settings): Promise<Attachment | null> {
  if (!s.attach_resume || !s.resume_path) return null;
  const admin = await adminDb();
  const { data: file } = await admin.storage.from("resumes").download(s.resume_path);
  if (!file) return null;
  return {
    filename: s.resume_filename || "Resume.pdf",
    mime: file.type || "application/pdf",
    data: new Uint8Array(await file.arrayBuffer()),
  };
}

export async function sentTodayCount(db: DB, userId: string, s: Settings) {
  const { count } = await db
    .from("contacts")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("send_status", "sent")
    .gte("sent_at", sendCountStart(s as { daily_reset_at?: string | null }));
  return count ?? 0;
}

/**
 * Sends approved (or, with review off, pending) emails. Runs the Gmail preflight BEFORE claiming any contact;
 * if it fails, this throws and nothing is claimed or sent. Company sends only send that exact company and
 * never approve anything themselves.
 */
export async function sendPending(db: DB, userId: string, s: Settings, maxThisRun = 50, origin: string | null = null, company: string | null = null) {
  const count = await sentTodayCount(db, userId, s);
  // Sending one company on purpose ignores the daily safety cap (still max per-company limit).
  const quota = company
    ? Math.max(1, Math.min(s.contacts_per_job || 15, 15))
    : Math.min(maxThisRun, remainingQuota(s.daily_limit, count));
  if (!quota) return 0;
  // With review on, only emails you approved go out
  let q = db
    .from("contacts")
    .select("*, jobs(title, url, company)")
    .eq("user_id", userId)
    .in("send_status", sendableStatuses(s.require_approval))
    .is("sent_at", null);
  if (company) q = q.eq("company", company);
  // Most recently approved/found first, so the contacts you just approved go out first
  const { data: pending } = await q.order("created_at", { ascending: false }).limit(quota);
  if (!pending?.length) return 0;
  // Fail closed before claiming contacts: profile + gmail.send scope + saved sender must all check out.
  const sender = await requireGmailPreflight(userId, s.sender_email);
  const attachment = await loadResume(s);
  let sent = 0;
  for (const c of (pending ?? []) as ContactWithJob[]) {
    if (isExcludedContact(c, s.excluded_companies)) {
      await db.from("contacts").update({ send_status: "skipped", error: "Your current company or an excluded company" }).eq("id", c.id).is("sent_at", null);
      continue;
    }
    // Claim the row first so two runs at once (scheduled + button) can never email the same person twice.
    const { data: claimed } = await db.from("contacts").update({ send_status: "sending" })
      .eq("id", c.id).in("send_status", sendableStatuses(s.require_approval)).is("sent_at", null).select("id");
    if (!claimed?.length) continue;
    const { subject, body } = composeEmail(s, c);
    try {
      const r = await sendGmail(userId, sender, c.email, subject, body, attachment, trackedHtml(body, c.id, origin, !!s.resume_path));
      await db.from("contacts").update({ send_status: "sent", sent_at: new Date().toISOString(), error: null, delivery_status: "sent", gmail_message_id: r?.id ?? null }).eq("id", c.id);
      sent++;
    } catch (e) {
      // Never retried: a failed send stays failed so nobody gets a duplicate.
      await db.from("contacts").update({ send_status: "failed", error: String((e as Error).message).slice(0, 500) }).eq("id", c.id);
    }
  }
  return sent;
}

/** One small, resumable step. Persists progress after each unit so interrupted runs still advance. */
export async function runStep(db: DB, userId: string, opts: { full?: boolean; origin?: string | null } = {}) {
  const s = await getSettings(db, userId);
  const log: string[] = [];
  // Gmail preflight first: if it fails, jobs/contacts may still be found but nothing is sent or claimed.
  const pre = await (await gmailLib()).gmailPreflight(userId, s.sender_email);
  if (!pre.ok) log.push(pre.reason);
  const { count: todayJobs } = await db
    .from("jobs")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .neq("source", "manual")
    .gte("created_at", startOfDayUtc());
  if (!todayJobs || opts.full) {
    const added = await fetchDailyJobs(db, userId, s, log);
    log.push(`Found ${added} new jobs`);
    const { data: freshest } = await db
      .from("jobs")
      .select("posted_at")
      .eq("user_id", userId)
      .not("posted_at", "is", null)
      .order("posted_at", { ascending: false })
      .limit(1);
    if (freshest?.[0]?.posted_at) log.push(`Newest job posted ${timeAgo(freshest[0].posted_at)}`);
    if (!opts.full) return log;
  }
  const { data: next } = await db
    .from("jobs")
    .select("id")
    .eq("user_id", userId)
    .eq("status", "new")
    .order("created_at")
    .limit(opts.full ? 5 : 1);
  for (const j of next ?? []) {
    try {
      const n = await processJob(db, userId, j.id, s);
      log.push(`Found ${n} contacts — check verification in the Review queue`);
    } catch (e) {
      log.push(`Job failed: ${(e as Error).message}`);
      if (e instanceof ApolloKeyError || e instanceof SnovKeyError || e instanceof HunterKeyError) break;
    }
  }
  if (!pre.ok) {
    log.push("Sent 0 emails (sending paused until Gmail is fixed)");
    return log;
  }
  try {
    const sent = await sendPending(db, userId, s, opts.full ? 50 : 5, opts.origin ?? null);
    log.push(`Sent ${sent} emails`);
  } catch (e) {
    log.push(`Sending stopped: ${(e as Error).message}`);
  }
  return log;
}

/** Never reach out to Yash's current employer (Dassault Systèmes and its brands) or user-excluded companies. */
export function isOwnCompany(company?: string | null, domain?: string | null, excluded: readonly string[] = []) {
  return isExcludedCompany(company, domain, excluded);
}
