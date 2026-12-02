# Role Radar Outreach

Personal job-switch dashboard: finds LinkedIn + Naukri jobs from the last 24 hours, filters senior roles, anything above
your experience cap and your current employer, finds HR / recruiter / hiring-manager contacts, puts every email in an
editable review queue, and sends approved emails from **your own Gmail** with your resume attached and open /
resume-click tracking.

This version runs **without Lovable**: your own Supabase project, direct Google OAuth for Gmail, direct Firecrawl,
optional Google Gemini, and any scheduler.

| Was (Lovable) | Now |
|---|---|
| Lovable Cloud | Your Supabase project (`supabase/migrations/…_role_radar_schema.sql`) |
| `@lovable.dev/cloud-auth-js` | `@supabase/supabase-js` email + password auth with password reset |
| Connector gateway → Gmail | Google OAuth 2.0 popup + Gmail REST API, per-user refresh tokens encrypted with AES-256-GCM |
| Connector gateway → Firecrawl | `https://api.firecrawl.dev` with `FIRECRAWL_API_KEY` |
| Lovable AI Gateway | Google Gemini (`GEMINI_API_KEY`, optional; falls back to a built-in extractor) |
| Lovable cron | Supabase pg_cron + pg_net (or Vercel Cron / any HTTP scheduler) with `CRON_SECRET` |

Stack: TanStack Start v1 (React 19, Vite, SSR, server functions), TypeScript, Tailwind CSS v4, shadcn/ui, sonner,
Supabase. Deploy target: Cloudflare Workers (default) or Vercel/Node.

---

## 1. Run locally

Requires Node 22+ and Python 3.8+ (only for the local tools).

```sh
npm install            # .npmrc sets legacy-peer-deps
cp .env.example .env   # then fill it in (sections 2–4)
npm run dev            # http://localhost:8080
```

Scripts: `npm test` (Vitest), `npm run test:py` (Python tool tests), `npm run typecheck`, `npm run build`,
`npm run build:zips` (rebuild the downloadable local tools), `npm run import:data` (migration, section 7).

## 2. Supabase setup

1. Create a project at supabase.com (free tier is fine).
2. **SQL editor** → paste and run `supabase/migrations/20261202000000_role_radar_schema.sql`
   (or `supabase link` + `supabase db push`). It creates every table, default, unique key, RLS policy and the
   private `resumes` storage bucket.
3. **Project settings → API**: copy the URL, the publishable/anon key and the service-role key into `.env`
   (`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`,
   `SUPABASE_SERVICE_ROLE_KEY`). The service-role key is server-only.
4. **Authentication → URL configuration**: Site URL = your app URL; add `https://<your-domain>/auth` and
   `http://localhost:8080/auth` to Redirect URLs (used by sign-up confirmation and password reset).
5. Sign up in the app once. To let your account see everyone's Gmail status (metadata only):
   `insert into public.gmail_status_managers (user_id) values ('<your auth user id>');`

## 3. Google Cloud OAuth setup (Gmail)

1. console.cloud.google.com → create a project → **APIs & Services → Library** → enable **Gmail API**.
2. **OAuth consent screen**: External, app name "Role Radar", your email as support/developer contact.
   Scopes: `userinfo.email`, `gmail.readonly`, `gmail.send`.
   **Test users**: add the Gmail address you'll send from (e.g. your personal Gmail).
   While the app is in *Testing*, Google expires refresh tokens after 7 days — the dashboard shows
   "reconnect required"; click **Reconnect Gmail**. (Publishing the app avoids this but needs Google verification
   for the restricted Gmail scopes.)
3. **Credentials → Create credentials → OAuth client ID → Web application**.
   - Authorized JavaScript origins: `https://<your-domain>` and `http://localhost:8080`
   - Authorized redirect URIs: `https://<your-domain>/api/public/oauth/gmail/return` and
     `http://localhost:8080/api/public/oauth/gmail/return`
4. Put the client ID/secret in `GOOGLE_OAUTH_CLIENT_ID` / `GOOGLE_OAUTH_CLIENT_SECRET`, the redirect URI for that
   environment in `GOOGLE_OAUTH_REDIRECT_URI`, and the app URL in `APP_ORIGIN`.
5. `APP_USER_CONNECTION_KEY_SECRET`: `openssl rand -base64 32` (or in PowerShell
   `[Convert]::ToBase64String((1..32 | % { Get-Random -Max 256 }))`). Changing it later means everyone reconnects.

In the app: **Search & template → Connect my Gmail**. If Google shows `redirect_uri_mismatch`, open
**Gmail connection diagnostic**: it shows the exact redirect URI to add and classifies any pasted Google error.

How it works: the popup's return page only forwards the one-time code to the dashboard tab that started the flow
(origin-checked `postMessage`, or a nonce-scoped `BroadcastChannel` when Google severs `window.opener`). That tab's
signed-in server function verifies the one-time state, exchanges the code with PKCE, encrypts the refresh token
(`iv12|tag16|ciphertext`, base64) into `app_user_connections`, and acknowledges so the popup closes. Access
tokens are refreshed on demand; `invalid_grant`/401 marks the connection `reconnect_required`. Nobody can use
another user's Gmail — there is no shared fallback.

## 4. Other keys

- `FIRECRAWL_API_KEY` (firecrawl.dev): Naukri search, LinkedIn backup search, public LinkedIn people search.
  Out of credits shows as a visible "402" warning.
- `GEMINI_API_KEY` (aistudio.google.com, optional): better job-detail extraction. Missing, invalid, expired or
  rate-limited keys silently fall back to the built-in extractor + DNS-checked domain guess.
- Apollo / Snov.io / Hunter keys are pasted **in the app** (Search & template) and stored per user, server-only.
- `CRON_SECRET`: any long random string.

## 5. Scheduler (hourly automatic run)

Turn on **Run automatically** in the dashboard, then schedule `POST /api/public/jobs/daily-run` with
`Authorization: Bearer <CRON_SECRET>`. Each call does one small resumable step per auto-enabled user
(find jobs once a day → one job's contacts → up to 5 approved sends), so a cut-short call loses nothing.

- **Supabase pg_cron (recommended, free, any host)**: edit and run `supabase/scheduler.sql`.
- **Vercel Cron**: `vercel.json` is included (hourly crons need a Pro plan; Vercel sends the
  `CRON_SECRET` bearer automatically as a GET, which the route accepts).
- **Anything else** (GitHub Actions, cron-job.org): `curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://<domain>/api/public/jobs/daily-run`.

## 6. Deployment

**Cloudflare Workers (default)**

```sh
npm run build                       # NITRO_PRESET defaults to cloudflare-module
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY   # repeat for every server variable in .env.example
npx wrangler deploy --config .output/server/wrangler.json
```

`VITE_*` variables are baked in at build time, so set them in your shell/CI before `npm run build`.
Worker name and `nodejs_compat` come from `wrangler.jsonc`.

**Vercel**: import the repo, set all variables from `.env.example` in Project → Settings → Environment
Variables, and set `NITRO_PRESET=vercel`. Build command `npm run build`.

**Any Node host**: `NITRO_PRESET=node-server npm run build && node .output/server/index.mjs`.

After deploying: update `APP_ORIGIN`, `GOOGLE_OAUTH_REDIRECT_URI`, the Google redirect URI list and Supabase
redirect URLs to the real domain.

## 7. Migrating your data from Lovable

1. **Before leaving Lovable**: in the Lovable Cloud backend view, export each table as CSV (`jobs`, `contacts`,
   `outreach_settings`, `internal_contacts`, `internal_people`, `naukri_bumps`, `gmail_test_history`,
   `walkin_updates`, `apollo_keys`, `hunter_keys`, `snov_keys`, `gmail_status_managers`). Name each file
   `<table>.csv` and put them in one folder. Download your resume from the app.
2. Sign up in the new app (passwords cannot be exported) and copy your new user id from Supabase → Authentication.
3. Import (rows are upserted, so re-running is safe):
   ```sh
   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npm run import:data -- --dir ./export --new-user-id <new-uuid> --old-user-id <old-uuid> --dry-run
   # then the same without --dry-run
   ```
   `--old-user-id` keeps only your own rows — your Lovable export also contains a second account, which must not be imported into yours. `app_user_connections` is not imported (tokens were encrypted with Lovable's key).
4. In the app: re-upload the resume, set the From email, **Connect my Gmail**, re-check keys.

## 10. Finding jobs and real contacts

- **Company career sites** (Search & template → Company career sites): paste Greenhouse, Lever, Ashby or Workday
  links, or click **Find career sites for my companies** to auto-detect Greenhouse/Lever/Ashby boards for companies
  in your jobs and HR lists. Every Find jobs / scheduled run pulls jobs posted in the last 24 h that match your
  keywords and location. Free, no API key. Workday boards can't be auto-detected — paste the link from the
  company's careers page (e.g. `https://acme.wd5.myworkdayjobs.com/External`).
- **Email format learning**: when the app has to guess an email ("likely"), it first looks at your own past sends
  to that company — a format that got through is reused; a format that bounced more than it delivered is avoided.

## 8. Local tools

- `tools/linkedin-local` — Python stdlib LinkedIn fetcher for when LinkedIn blocks the server. Reads the Supabase
  URL + publishable key from `config.json` (see `config.example.json`), signs in once, stores only a refresh token.
- `tools/naukri-local` — Playwright helper that saves your unchanged Naukri headline on your computer only.

Both are downloadable from the dashboard. After editing them run `npm run build:zips`.

## 9. Tests

`npm test` runs Vitest: ported tests (template, LinkedIn parsing/retries, contact summary, routing, sender email,
search retry, job keywords, email guess, internal data, Naukri bump) plus tests for each business rule
(24 h freshness, experience cap, employer exclusion, Gmail preflight fail-closed, per-user Gmail isolation,
no send retries, From header, visible contact-search errors, daily cap, cron auth, OAuth flow, token encryption,
optional AI fallback, data import). `npm run test:py` runs the Python tool tests.

Manual end-to-end check: sign in → Find jobs → see jobs appear → Find contacts → edit in Review → Send template test
to me (check your inbox + test history) → Approve → Send {Company} → see it in Sent → open the email and confirm the
open count increments.
