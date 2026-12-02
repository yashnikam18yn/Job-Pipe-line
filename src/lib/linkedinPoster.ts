// Free, key-less real contacts: the recruiter LinkedIn shows under "Meet the hiring team" on a public job page.
// Browser-safe parsing only; fetching happens in outreach.server.ts.

export type JobPoster = { first_name: string; last_name: string; linkedin_url: string };

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();

/**
 * Full last name from a profile slug when the page only shows an initial:
 * ("Nirpesh", "J", "nirpeshjindal") -> "Jindal"; ("Priya", "S", "priya-sharma-1a2b3c") -> "Sharma".
 */
export function lastNameFromSlug(first: string, lastInitial: string, slug: string): string | null {
  const f = first.toLowerCase().replace(/[^a-z]/g, "");
  const init = lastInitial.toLowerCase().replace(/[^a-z]/g, "").charAt(0);
  if (!f || !init) return null;
  const parts = decodeURIComponent(slug).toLowerCase().split("-").filter((p) => /^[a-z]+$/.test(p));
  // "priya-sharma-xxxx": a separate word right after the first name
  const idx = parts.indexOf(f);
  if (idx >= 0 && parts[idx + 1]?.startsWith(init) && parts[idx + 1]!.length >= 2) return cap(parts[idx + 1]!);
  // "nirpeshjindal": first name glued to the last name
  const glued = parts.find((p) => p.startsWith(f) && p.length > f.length + 1);
  if (glued) {
    const rest = glued.slice(f.length);
    if (rest.startsWith(init) && rest.length >= 2 && rest.length <= 20) return cap(rest);
  }
  return null;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Reads the recruiter card from a public LinkedIn job page. Null when the page doesn't show one. */
export function parseJobPoster(html: string): JobPoster | null {
  const i = html.indexOf("message-the-recruiter");
  if (i < 0) return null;
  const block = html.slice(i, i + 4000);
  const href = block.match(/href="(https:\/\/[a-z]{2,3}\.linkedin\.com\/in\/([^"/?]+))/);
  const shown = decode(block.match(/base-main-card__title[^>]*>([\s\S]*?)<\/h3>/)?.[1]?.replace(/<[^>]+>/g, "") ?? "")
    || decode(block.match(/aria-label="Message ([^"]+)"/)?.[1] ?? "");
  if (!href || !shown) return null;
  const slug = href[2]!;
  const words = shown.replace(/[^\p{L}\s.'-]/gu, "").split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const first = words[0]!;
  const lastShown = words[words.length - 1]!.replace(/\.$/, "");
  const last = lastShown.length > 1 ? lastShown : lastNameFromSlug(first, lastShown, slug);
  if (!last) return null;
  return { first_name: first, last_name: last, linkedin_url: href[1]!.replace(/^https:\/\/[a-z]{2,3}\./, "https://www.") };
}
