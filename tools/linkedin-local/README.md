# Role Radar — local LinkedIn job fetcher

LinkedIn often blocks cloud servers. This tool runs on your own computer and saves fresh jobs into your dashboard.
Python 3.8+ standard library only — nothing to install.

1. Copy `config.example.json` to `config.json` and fill in your Supabase project URL and **publishable (anon) key**
   (Supabase → Project settings → API). Never put the service-role key here.
   Leave `keywords` / `location` empty to use the ones saved in the dashboard.
2. `python linkedin_local.py login` — signs in once with your dashboard email + password. The password is not stored;
   only a refresh token is kept in `~/.role-radar-linkedin/session.json`.
3. `python linkedin_local.py run` (or `--dry-run` to preview).

Windows: double-click `setup-windows.bat` once, then `run-windows.bat`. To schedule it, add `run-windows.bat`
to Task Scheduler (e.g. every 3 hours).

Rules applied (same as the dashboard): only jobs posted in the last 24 h; senior titles (lead, principal, staff,
architect, manager, SDE3…) and postings asking for more than your experience cap are skipped; your current employer
(Dassault Systèmes and its brands) and your excluded companies are never saved; URLs are normalised and de-duplicated.
Keywords are searched one after another, and the tool stops if LinkedIn rate-limits (429).
