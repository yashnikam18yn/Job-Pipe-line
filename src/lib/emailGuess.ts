// Free "likely email" builder: infers a company's email format from public examples.
export type Pattern = "first.last" | "firstlast" | "first" | "flast" | "first_last" | "f.last" | "firstl";

const clean = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");

export function buildEmail(p: Pattern, first: string, last: string, domain: string): string | null {
  const f = clean(first), l = clean(last);
  if (!f || !l || !domain) return null;
  const local = {
    "first.last": `${f}.${l}`,
    firstlast: `${f}${l}`,
    first: f,
    flast: `${f[0]}${l}`,
    first_last: `${f}_${l}`,
    "f.last": `${f[0]}.${l}`,
    firstl: `${f}${l[0]}`,
  }[p];
  return `${local}@${domain.toLowerCase()}`;
}

/** Pick the most common format among real addresses seen at this domain; defaults to first.last. */
export function inferPattern(emails: string[], domain: string): Pattern {
  const counts: Record<string, number> = {};
  const d = `@${domain.toLowerCase()}`;
  for (const raw of emails) {
    const e = raw.toLowerCase();
    if (!e.endsWith(d)) continue;
    const local = e.slice(0, -d.length);
    if (/^(info|hr|careers?|jobs|contact|support|sales|hello|admin|recruit\w*|talent|noreply|no-reply)$/.test(local)) continue;
    let p: Pattern | null = null;
    if (/^[a-z]{2,}\.[a-z]{2,}$/.test(local)) p = "first.last";
    else if (/^[a-z]\.[a-z]{2,}$/.test(local)) p = "f.last";
    else if (/^[a-z]{2,}_[a-z]{2,}$/.test(local)) p = "first_last";
    if (p) counts[p] = (counts[p] ?? 0) + 1;
  }
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return (best?.[0] as Pattern) ?? "first.last";
}

export function linkedinNote(firstName: string | null | undefined, company: string | null | undefined, role: string | null | undefined): string {
  const hi = firstName ? `Hi ${firstName},` : "Hi,";
  const r = role ? ` for the ${role} role` : "";
  const note = `${hi} I'm a Java backend engineer (2.5+ yrs, Dassault Systèmes) interested in opportunities at ${company ?? "your company"}${r}. Could I share my resume or be referred to the hiring team? Thanks!`;
  return note.slice(0, 300); // LinkedIn connection-note limit
}

/* ---------- Learning the real format from your own send history ---------- */

export const PATTERN_ORDER: Pattern[] = ["first.last", "flast", "firstlast", "f.last", "first", "first_last", "firstl"];

/** Which known format produced this address for this person (null when it matches none). */
export function classifyLocal(email: string, first: string | null | undefined, last: string | null | undefined): Pattern | null {
  const [local, domain] = email.toLowerCase().split("@");
  if (!local || !domain || !first || !last) return null;
  for (const p of PATTERN_ORDER) {
    if (buildEmail(p, first, last, domain) === `${local}@${domain}`) return p;
  }
  return null;
}

/** "Priya R. Sharma" -> first "Priya", last "Sharma". */
export function splitName(name: string | null | undefined, firstName?: string | null): { first: string; last: string } {
  const parts = (name ?? "").trim().split(/\s+/).filter((w) => w.replace(/\./g, "").length > 1);
  return { first: firstName?.trim() || parts[0] || "", last: parts.length > 1 ? parts[parts.length - 1]! : "" };
}

export type SentRow = { email: string; name?: string | null; first_name?: string | null; send_status: string; delivery_status?: string | null };
export type FormatStats = Partial<Record<Pattern, { ok: number; bounced: number }>>;

/** Per domain: how often each format was delivered without bouncing vs bounced. Only real sends count. */
export function learnFormats(rows: SentRow[]): Record<string, FormatStats> {
  const out: Record<string, FormatStats> = {};
  for (const r of rows) {
    if (r.send_status !== "sent") continue;
    const domain = r.email.toLowerCase().split("@")[1];
    if (!domain) continue;
    const { first, last } = splitName(r.name, r.first_name);
    const p = classifyLocal(r.email, first, last);
    if (!p) continue;
    const d = (out[domain] ??= {});
    const s = (d[p] ??= { ok: 0, bounced: 0 });
    if (r.delivery_status === "bounced") s.bounced++; else s.ok++;
  }
  return out;
}

export type FormatChoice = { pattern: Pattern; source: "history" | "examples" | "default"; ok: number; bounced: number };

/**
 * Best format for a domain: a format proven by your past sends wins; otherwise the format seen in public/list
 * examples, unless that format already bounced here and never worked — then the next untried format.
 */
export function chooseFormat(stats: FormatStats | undefined, exampleEmails: string[], domain: string): FormatChoice {
  const entries = Object.entries(stats ?? {}) as Array<[Pattern, { ok: number; bounced: number }]>;
  const proven = entries
    .map(([p, s]) => ({ p, s, score: s.ok - 3 * s.bounced }))
    .filter((x) => x.s.ok > 0 && x.score > 0)
    .sort((a, b) => b.score - a.score || b.s.ok - a.s.ok);
  if (proven[0]) return { pattern: proven[0].p, source: "history", ok: proven[0].s.ok, bounced: proven[0].s.bounced };
  // Avoid a format that never worked here, or that bounces more often than it gets through.
  const failed = new Set(entries.filter(([, s]) => (s.bounced > 0 && s.ok === 0) || (s.bounced >= 2 && s.bounced > s.ok)).map(([p]) => p));
  const hasExamples = exampleEmails.some((e) => e.toLowerCase().endsWith(`@${domain.toLowerCase()}`));
  const fromExamples = inferPattern(exampleEmails, domain);
  if (hasExamples && !failed.has(fromExamples)) return { pattern: fromExamples, source: "examples", ok: 0, bounced: 0 };
  const next = PATTERN_ORDER.find((p) => !failed.has(p)) ?? "first.last";
  return { pattern: next, source: "default", ok: 0, bounced: 0 };
}
