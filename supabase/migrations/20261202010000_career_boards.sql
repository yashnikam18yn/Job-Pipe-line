-- Company career sites (Greenhouse / Lever / Ashby / Workday URLs) searched for fresh jobs.
alter table public.outreach_settings add column if not exists career_boards text[] not null default '{}';
