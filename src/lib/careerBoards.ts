// Company career sites (applicant tracking systems) as a free, key-less job source.
// Greenhouse, Lever and Ashby have public JSON job boards; Workday has a public JSON search endpoint.
// Browser-safe: parsing and filtering only. Fetching happens in outreach.server.ts.

export type BoardProvider = "greenhouse" | "lever" | "ashby" | "workday";
export type Board = { provider: BoardProvider; token: string; host?: string; site?: string; url: string };
export type BoardJob = { url: string; title: string; company: string; location: string; postedAt: string | null; description?: string | undefined };

/** Turns a pasted careers URL (or "greenhouse:stripe") into a board we can query. Returns null if unsupported. */
export function parseBoard(raw: string): Board | null {
  const v = raw.trim();
  if (!v) return null;
  const short = v.match(/^(greenhouse|lever|ashby):([a-z0-9._-]+)$/i);
  if (short) {
    const provider = short[1]!.toLowerCase() as BoardProvider;
    const token = short[2]!.toLowerCase();
    return { provider, token, url: boardUrl(provider, token) };
  }
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split("/").filter(Boolean);
  if (/(^|\.)greenhouse\.io$/.test(host)) {
    const token = (u.searchParams.get("for") ?? (seg[0] === "embed" ? null : seg[0]) ?? "").toLowerCase();
    return token ? { provider: "greenhouse", token, url: boardUrl("greenhouse", token) } : null;
  }
  if (host === "jobs.lever.co" || host === "jobs.eu.lever.co") return seg[0] ? { provider: "lever", token: seg[0].toLowerCase(), url: boardUrl("lever", seg[0].toLowerCase()) } : null;
  if (host === "jobs.ashbyhq.com") return seg[0] ? { provider: "ashby", token: seg[0], url: boardUrl("ashby", seg[0]) } : null;
  const wd = host.match(/^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (wd) {
    // https://acme.wd5.myworkdayjobs.com/en-US/External  or  /External/job/...
    const site = seg.find((s) => !/^[a-z]{2}-[A-Z]{2}$/.test(s) && s !== "job" && s !== "details");
    if (!site) return null;
    return { provider: "workday", token: wd[1]!, host, site, url: `https://${host}/${site}` };
  }
  return null;
}

export function boardUrl(provider: BoardProvider, token: string) {
  return provider === "greenhouse" ? `https://boards.greenhouse.io/${token}`
    : provider === "lever" ? `https://jobs.lever.co/${token}`
    : provider === "ashby" ? `https://jobs.ashbyhq.com/${token}`
    : token;
}

/** Public API endpoint for a board. */
export function boardApi(b: Board): { url: string; init?: RequestInit } {
  switch (b.provider) {
    case "greenhouse": return { url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(b.token)}/jobs?content=false` };
    case "lever": return { url: `https://api.lever.co/v0/postings/${encodeURIComponent(b.token)}?mode=json` };
    case "ashby": return { url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(b.token)}?includeCompensation=false` };
    case "workday": return {
      url: `https://${b.host}/wday/cxs/${b.token}/${b.site}/jobs`,
      init: { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: "" }) },
    };
  }
}

const prettyCompany = (token: string) => token.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const iso = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(typeof v === "number" ? v : String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/** Workday says "Posted Today", "Posted Yesterday", "Posted 3 Days Ago", "Posted 30+ Days Ago". */
export function workdayPostedAt(text: string | undefined, now = new Date()): string | null {
  const t = (text ?? "").toLowerCase();
  if (/today/.test(t)) return now.toISOString();
  if (/yesterday/.test(t)) return new Date(now.getTime() - 86_400_000).toISOString();
  const m = t.match(/(\d+)\+?\s*days?\s+ago/);
  return m ? new Date(now.getTime() - Number(m[1]) * 86_400_000).toISOString() : null;
}

/** Normalises each provider's JSON into BoardJob[]. */
export function parseBoardJobs(b: Board, json: any, companyName?: string): BoardJob[] {
  const company = companyName || prettyCompany(b.token);
  switch (b.provider) {
    case "greenhouse":
      return (json?.jobs ?? []).map((j: any) => ({
        url: String(j.absolute_url ?? ""), title: String(j.title ?? ""), company,
        location: String(j.location?.name ?? ""), postedAt: iso(j.first_published ?? j.updated_at),
      }));
    case "lever":
      return (Array.isArray(json) ? json : []).map((j: any) => ({
        url: String(j.hostedUrl ?? ""), title: String(j.text ?? ""), company,
        location: [j.categories?.location, ...(j.categories?.allLocations ?? [])].filter(Boolean).join(", "),
        postedAt: iso(j.createdAt), description: j.descriptionPlain ? String(j.descriptionPlain).slice(0, 2000) : undefined,
      }));
    case "ashby":
      return (json?.jobs ?? []).filter((j: any) => j.isListed !== false).map((j: any) => ({
        url: String(j.jobUrl ?? ""), title: String(j.title ?? ""), company,
        location: [j.location, ...(j.secondaryLocations ?? []).map((l: any) => l?.location)].filter(Boolean).join(", "),
        postedAt: iso(j.publishedAt),
      }));
    case "workday":
      return (json?.jobPostings ?? []).map((j: any) => ({
        url: `https://${b.host}/${b.site}${j.externalPath ?? ""}`, title: String(j.title ?? ""), company,
        location: String(j.locationsText ?? ""), postedAt: workdayPostedAt(j.postedOn),
      }));
  }
}

const GENERIC = new Set(["developer", "engineer", "software", "development", "dev", "role", "jobs", "job", "senior", "sr", "junior", "jr", "i", "ii", "and", "the", "of"]);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]+/g, " ").trim();
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]/g, "");

/** A title matches a keyword if it contains the phrase, or all of its specific words (e.g. "Java Backend Developer" → java + backend). */
export function titleMatchesKeyword(title: string, keyword: string): boolean {
  const t = norm(title);
  const k = norm(keyword);
  if (!k) return false;
  if (` ${t} `.includes(` ${k} `) || squash(title).includes(squash(keyword))) return true;
  const words = k.split(" ").filter((w) => w && !GENERIC.has(w));
  return words.length > 0 && words.every((w) => ` ${t} `.includes(` ${w} `));
}

const INDIA = /\b(india|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|gurgaon|gurugram|noida|delhi|new delhi|kolkata|ahmedabad|kochi|coimbatore|jaipur|indore|chandigarh|thiruvananthapuram|trivandrum|mysore|mysuru|nagpur|vadodara|bhubaneswar|remote\s*-?\s*in)\b/i;

/** Location filter. "India" also accepts Indian city names; an empty setting accepts everything. */
export function locationMatches(jobLocation: string, wanted: string): boolean {
  const w = wanted.trim().toLowerCase();
  if (!w || w === "anywhere") return true;
  const l = jobLocation.toLowerCase();
  if (w === "india") return INDIA.test(l);
  return l.includes(w) || (/remote/.test(w) && /remote/.test(l));
}

/** Keep fresh (≤ 24 h), relevant, correctly located jobs. Jobs without a posting date are dropped (can't prove freshness). */
export function filterBoardJobs(jobs: BoardJob[], keywords: string[], location: string, now = new Date()): BoardJob[] {
  const seen = new Set<string>();
  return jobs.filter((j) => {
    if (!j.url || !j.title || seen.has(j.url)) return false;
    seen.add(j.url);
    if (!j.postedAt || now.getTime() - new Date(j.postedAt).getTime() > 24 * 3_600_000) return false;
    if (!keywords.some((k) => titleMatchesKeyword(j.title, k))) return false;
    return locationMatches(j.location, location);
  });
}
