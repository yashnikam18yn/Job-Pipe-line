-- Role Radar Outreach — full schema for a fresh Supabase project.
-- Recreates every table, column, default, unique key, RLS policy and the private `resumes` bucket
-- from the Lovable project (drizzle migrations 0000–0014 + later Gmail/test-history tables).
-- user_id columns are plain uuids (no FK to auth.users), matching the original.

create extension if not exists pgcrypto;

-- ───────────────────────── outreach_settings ─────────────────────────
create table if not exists public.outreach_settings (
  user_id uuid primary key,
  keywords text not null default 'Java Backend Developer',
  location text not null default 'India',
  target_titles text[] not null default array['HR','Recruiter','Talent Acquisition','Engineering Manager','SDE 2','Senior Software Engineer'],
  daily_limit int not null default 100,
  contacts_per_job int not null default 15,
  auto_enabled boolean not null default false,
  template_subject text not null default 'Java Backend Engineer (2.5+ yrs) – {{job_title}} at {{company}}',
  template_body text not null default E'Hi {{first_name}},\n\nI came across the {{job_title}} opening at {{company}} and wanted to reach out directly.\n\nI''m a Java backend engineer with 2.5+ years in Java, Spring Boot, microservices, Kafka/RabbitMQ, Redis and React.\n\n{{job_reference}}\nLinkedIn: {{linkedin}}\n\nI''ve attached my resume. Would you be open to a quick chat, or referring me for this role?\n\nThanks,\nYash Nikam',
  updated_at timestamptz not null default now(),
  linkedin_url text not null default '',
  attach_resume boolean not null default true,
  resume_path text,
  resume_filename text,
  apollo_status text not null default 'unknown',
  apollo_error text,
  apollo_checked_at timestamptz,
  hunter_status text not null default 'unknown',
  hunter_error text,
  snov_status text not null default 'unknown',
  snov_error text,
  require_approval boolean not null default true,
  daily_reset_at timestamptz,
  use_internal_emails boolean not null default false,
  sender_email text,
  max_experience_years int not null default 5,
  excluded_companies text[] not null default '{}',
  -- retired columns kept so exported data imports cleanly (no UI)
  applicant_name text,
  career_mode text,
  applicant_skills text,
  walkins_enabled boolean not null default false
);
comment on column public.outreach_settings.sender_email is 'Preferred From address; sends must verify it matches the connected Gmail account. NULL uses the connected account.';
grant select, insert, update, delete on public.outreach_settings to authenticated;
grant all on public.outreach_settings to service_role;
alter table public.outreach_settings enable row level security;
drop policy if exists "own settings" on public.outreach_settings;
create policy "own settings" on public.outreach_settings for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ───────────────────────── jobs ─────────────────────────
create table if not exists public.jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  title text not null default '',
  company text not null default '',
  company_domain text,
  url text,
  source text not null default 'manual',
  description text,
  status text not null default 'new',
  error text,
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  unique (user_id, url)
);
create index if not exists jobs_user_status_idx on public.jobs(user_id, status);
grant select, insert, update, delete on public.jobs to authenticated;
grant all on public.jobs to service_role;
alter table public.jobs enable row level security;
drop policy if exists "own jobs" on public.jobs;
create policy "own jobs" on public.jobs for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ───────────────────────── contacts ─────────────────────────
create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  job_id uuid references public.jobs(id) on delete cascade,
  apollo_id text,
  name text not null default '',
  first_name text,
  title text,
  email text not null,
  email_status text,
  linkedin_url text,
  company text,
  send_status text not null default 'pending',
  error text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  custom_subject text,
  custom_body text,
  gmail_message_id text,
  delivery_status text,
  bounce_reason text,
  opened_at timestamptz,
  open_count integer not null default 0,
  resume_opened_at timestamptz,
  resume_open_count integer not null default 0,
  unique (user_id, email)
);
create index if not exists contacts_user_status_idx on public.contacts(user_id, send_status);
grant select, insert, update, delete on public.contacts to authenticated;
grant all on public.contacts to service_role;
alter table public.contacts enable row level security;
drop policy if exists "own contacts" on public.contacts;
create policy "own contacts" on public.contacts for all to authenticated
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ───────────────────────── provider keys (server / service role only) ─────────────────────────
create table if not exists public.apollo_keys (
  user_id uuid primary key,
  api_key text not null,
  updated_at timestamptz not null default now()
);
create table if not exists public.hunter_keys (
  user_id uuid primary key,
  api_key text not null,
  updated_at timestamptz not null default now()
);
create table if not exists public.snov_keys (
  user_id uuid primary key,
  client_id text not null,
  client_secret text not null,
  updated_at timestamptz not null default now()
);
grant all on public.apollo_keys, public.hunter_keys, public.snov_keys to service_role;
revoke all on public.apollo_keys, public.hunter_keys, public.snov_keys from anon, authenticated;
alter table public.apollo_keys enable row level security;
alter table public.hunter_keys enable row level security;
alter table public.snov_keys enable row level security;
-- (no policies: browsers can never read or write keys)

-- ───────────────────────── Gmail connections (server only) ─────────────────────────
create table if not exists public.app_user_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  connector_id text not null default 'google_mail',
  -- AES-256-GCM of the Google refresh token: base64(iv[12] | tag[16] | ciphertext)
  connection_key_ciphertext text,
  email text,
  scopes text,
  status text not null default 'connected' check (status in ('connected','reconnect_required')),
  last_error text,
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, connector_id)
);
grant all on public.app_user_connections to service_role;
revoke all on public.app_user_connections from anon, authenticated;
alter table public.app_user_connections enable row level security;

-- One-time OAuth state (CSRF + PKCE verifier), consumed by the authenticated opener.
create table if not exists public.gmail_oauth_states (
  state text primary key,
  user_id uuid not null,
  origin text not null,
  code_verifier text not null,
  created_at timestamptz not null default now()
);
grant all on public.gmail_oauth_states to service_role;
revoke all on public.gmail_oauth_states from anon, authenticated;
alter table public.gmail_oauth_states enable row level security;

create table if not exists public.gmail_status_managers (
  user_id uuid primary key,
  created_at timestamptz not null default now()
);
grant select on public.gmail_status_managers to authenticated;
grant all on public.gmail_status_managers to service_role;
alter table public.gmail_status_managers enable row level security;
drop policy if exists "read own manager row" on public.gmail_status_managers;
create policy "read own manager row" on public.gmail_status_managers for select to authenticated
  using (auth.uid() = user_id);

create table if not exists public.gmail_test_history (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  attempted_at timestamptz not null default now(),
  completed_at timestamptz,
  recipient text, -- null when sending was refused before a recipient was verified
  status text not null default 'pending' check (status in ('pending','accepted','failed')),
  detail text
);
create index if not exists gmail_test_history_user_idx on public.gmail_test_history(user_id, attempted_at desc);
grant select on public.gmail_test_history to authenticated;
grant all on public.gmail_test_history to service_role;
alter table public.gmail_test_history enable row level security;
drop policy if exists "read own test history" on public.gmail_test_history;
create policy "read own test history" on public.gmail_test_history for select to authenticated
  using (auth.uid() = user_id);

-- ───────────────────────── uploaded HR lists ─────────────────────────
create table if not exists public.internal_contacts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  email text not null,
  domain text not null,
  name text,
  company text,
  title text,
  source_file text,
  created_at timestamptz not null default now(),
  unique (user_id, email)
);
create index if not exists internal_contacts_user_domain on public.internal_contacts (user_id, domain);
grant select, insert, update, delete on public.internal_contacts to authenticated;
grant all on public.internal_contacts to service_role;
alter table public.internal_contacts enable row level security;
drop policy if exists "own internal contacts" on public.internal_contacts;
create policy "own internal contacts" on public.internal_contacts for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create table if not exists public.internal_people (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  title text,
  linkedin_url text not null,
  company text,
  domain text not null,
  source_file text,
  created_at timestamptz not null default now(),
  unique (user_id, linkedin_url)
);
create index if not exists internal_people_user_domain on public.internal_people (user_id, domain);
grant select, insert, update, delete on public.internal_people to authenticated;
grant all on public.internal_people to service_role;
alter table public.internal_people enable row level security;
drop policy if exists "own internal people" on public.internal_people;
create policy "own internal people" on public.internal_people for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ───────────────────────── Naukri reminders ─────────────────────────
create table if not exists public.naukri_bumps (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  bump_date date not null,
  slot text not null check (slot in ('morning','evening')),
  done_at timestamptz not null default now(),
  unique (user_id, bump_date, slot)
);
grant select, insert, update, delete on public.naukri_bumps to authenticated;
grant all on public.naukri_bumps to service_role;
alter table public.naukri_bumps enable row level security;
drop policy if exists naukri_bumps_owner on public.naukri_bumps;
create policy naukri_bumps_owner on public.naukri_bumps for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ───────────────────────── retired: walk-in updates (data kept, no UI) ─────────────────────────
create table if not exists public.walkin_updates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  source_url text,
  title text,
  details text,
  event_date date,
  venue text,
  eligibility text,
  public_emails text[] not null default '{}',
  registration_url text,
  posted_at timestamptz,
  created_at timestamptz not null default now()
);
grant select, insert, update, delete on public.walkin_updates to authenticated;
grant all on public.walkin_updates to service_role;
alter table public.walkin_updates enable row level security;
drop policy if exists "own walkin updates" on public.walkin_updates;
create policy "own walkin updates" on public.walkin_updates for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ───────────────────────── storage: private resumes bucket ─────────────────────────
insert into storage.buckets (id, name, public)
values ('resumes', 'resumes', false)
on conflict (id) do update set public = false;

drop policy if exists "own resume read" on storage.objects;
drop policy if exists "own resume insert" on storage.objects;
drop policy if exists "own resume update" on storage.objects;
drop policy if exists "own resume delete" on storage.objects;
create policy "own resume read" on storage.objects for select to authenticated
  using (bucket_id = 'resumes' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own resume insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'resumes' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own resume update" on storage.objects for update to authenticated
  using (bucket_id = 'resumes' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own resume delete" on storage.objects for delete to authenticated
  using (bucket_id = 'resumes' and (storage.foldername(name))[1] = auth.uid()::text);
