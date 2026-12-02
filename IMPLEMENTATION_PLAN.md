# Implementation plan — Role Radar Outreach without Lovable

Source: GitHub snapshot `e9728b6` of yashnikam18yn/Job-Pipe-line. That snapshot is **older than the live Lovable app**:
it did not contain the Gmail OAuth/connection code, `gmail_test_history`, `tools/linkedin-local`, or several
tests named in the brief. Those parts were built new from the specification here.

Legend: `[x]` implemented **and** covered by an automated test or a smoke check · `[~]` implemented, verified by
build/typecheck only (needs real Supabase/Google credentials for a live check) · `[ ]` not done.

## Architecture
- [x] Kept TanStack Start v1 + React 19 + Vite 8 + Tailwind v4 + shadcn/ui; replaced `@lovable.dev/vite-tanstack-config` with a plain `vite.config.ts` (build verified)
- [x] Deploy target chosen: Cloudflare Workers via Nitro `cloudflare-module` (default); `NITRO_PRESET=vercel|node-server` also supported — documented
- [x] Server-only code stays in `*.server.ts`, imported dynamically inside handlers
- [x] Design tokens (`src/styles.css`), Space Grotesk + JetBrains Mono, warm paper / signal orange kept verbatim (auth page screenshot checked)

## Replace Lovable pieces
- [x] Lovable Cloud → own Supabase: one SQL migration with every table, column, default, unique key, RLS policy, retired columns, `walkin_updates`, private `resumes` bucket + owner policies
- [x] `@lovable.dev/cloud-auth-js` removed → Supabase email/password, sign-up, **password reset**; unauthenticated users redirect to `/auth` (smoke-checked)
- [x] Gmail connector → Google OAuth popup (PKCE, offline, consent), origin-validated return page, postMessage + nonce BroadcastChannel, ack-then-close (unit tests)
- [x] Refresh tokens AES-256-GCM `iv12|tag16|ct` base64 with `APP_USER_CONNECTION_KEY_SECRET` (unit tests)
- [x] On-demand refresh, `reconnect_required` on `invalid_grant`/401 (unit tests)
- [x] `redirect_uri_mismatch` guidance with the exact URI (return page + diagnostic panel; unit tests)
- [x] No shared-owner Gmail fallback; `gmail_status_managers` only unlocks everyone's status metadata
- [x] AI gateway → Gemini (`GEMINI_API_KEY`), fails open to `heuristicExtract` + DNS-checked domain guess (unit tests)
- [x] Firecrawl gateway → `api.firecrawl.dev` with `FIRECRAWL_API_KEY`; 402/401/429 surfaced as readable warnings
- [x] Lovable cron → `CRON_SECRET` (constant-time, rotation via `CRON_SECRET_PREVIOUS`), `supabase/scheduler.sql` (pg_cron + pg_net + Vault), `vercel.json` (unit tests for auth; route smoke-checked 401)

## Dashboard
- [~] Stat cards: jobs, contacts (all pages), approved/waiting, sent today vs cap, bounced, opened
- [~] Buttons: Run now, Find jobs, Find all contacts (resumable), Send all waiting emails (confirm dialog), Reset daily limit (confirm), Check bounces
- [~] Live progressive job loading (polling every 4 s while searching) + progress indicator
- [~] Run log with per-source diagnostics (LinkedIn/Naukri counts, blocked/limited, Firecrawl backup, 402) — failures highlighted
- [~] Gmail "Sending paused" preflight banner
- [~] Review queue: edit subject/body with live preview, Approve / Approve all / Skip / Delete approved, likely-email checks
- [~] Send template test to me (server picks recipient) + per-card test; test-email history list; wording "accepted by Gmail", never "delivered"
- [~] Jobs: list, manual add by URL/JD, per-job Find contacts, Download LinkedIn tool, experience/exclusion filter applied
- [~] Contacts: grouped by company with verified/likely badges; Send {Company} (N) sorted by count, each with confirmation; never auto-approves
- [~] Sent: sent/failed, bounce reason, open & resume counts, "no bounce is not proof of delivery"
- [~] Naukri: morning/evening IST reminders + tab dot + local helper download (unchanged logic)
- [~] Internal data: Excel/CSV/PDF upload, list, delete, use-internal-emails toggle (unchanged logic, tests ported)
- [~] Search & template: keywords, location, titles, daily cap, per-company, auto run, require approval, internal emails, experience cap, excluded companies, template, LinkedIn, resume, From email, Gmail connect/reconnect/disconnect + diagnostic, Apollo/Snov/Hunter key cards with status/error/check time, Snov balance, managers' everyone-status
- [~] Guide rewritten for the new setup
- [x] Tracking routes `/api/public/t/o/$id` (gif) and `/api/public/t/r/$id` (signed URL redirect); tracked "View my resume" link added to outgoing HTML

## Business rules (each has a test)
- [x] Jobs only within 24 h; LinkedIn `f_TPR=r86400`, `sortBy=DD`; URLs normalized to www and de-duplicated
- [x] Employer list excluded everywhere (jobs, contacts, sends) + user `excluded_companies`
- [x] Experience cap configurable (`max_experience_years`), manual jobs bypass
- [x] Contact pipeline Apollo(verified) → Snov (LinkedIn names, then prospects) → Hunter → guessed pattern (MX-checked), per-company limit, UNIQUE(user_id,email)
- [x] Contact-search failures raise visible errors, never "0 contacts"; uploaded HR names still used
- [x] Read-only retries (3 attempts, 25 s, backoff + jitter, Retry-After); sequential keywords; stop LinkedIn after exhausted 429; Firecrawl fallback with warning; partial results kept
- [x] Never retry email sends
- [x] Gmail preflight (profile, gmail.send scope, sender match) before Run-now sending and every send; fails closed before claiming contacts; From = verified address
- [x] Per-user Gmail isolation
- [x] Daily cap from `daily_reset_at` or UTC midnight
- [x] Server keys never reach the browser; all server functions use the Supabase JWT middleware

## Data, tools, docs
- [x] `scripts/import-data.mjs` CSV import with user_id remap (unit tests)
- [x] `tools/linkedin-local` (new, Python stdlib, config-driven Supabase URL/key, refresh-token only) + 6 unittest tests
- [x] `tools/naukri-local` kept (no Supabase URL was hardcoded); tests pass
- [x] Downloadable zips rebuilt from `tools/` (`npm run build:zips`)
- [x] `.env.example`, README (Supabase, Google OAuth, env, scheduler, deploy, migration)

## Not verifiable here (needs your accounts)
- [ ] Live Google OAuth consent → token exchange → real send (needs your OAuth client + test user)
- [ ] Live Supabase run of the migration and a signed-in dashboard pass (needs your project keys)
- [ ] Live LinkedIn / Naukri / Firecrawl / Apollo / Snov / Hunter calls
- [ ] End-to-end checklist in README §9 — run it after setup
