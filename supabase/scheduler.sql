-- Hourly scheduler using Supabase pg_cron + pg_net (free, works with any host).
-- Run in Supabase → SQL editor AFTER deploying the app. Replace the two placeholders first.
-- Database → Extensions: enable pg_cron and pg_net (or run the two lines below).
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Store the secret in Vault instead of inlining it in the job definition.
select vault.create_secret('REPLACE_WITH_YOUR_CRON_SECRET', 'role_radar_cron_secret');

-- Every hour at :05, 02:30–17:30 UTC (08:00–23:00 IST). Each call does one small resumable step.
select cron.schedule(
  'role-radar-hourly',
  '5 3-17 * * *',
  $$
  select net.http_post(
    url := 'https://REPLACE_WITH_YOUR_APP_DOMAIN/api/public/jobs/daily-run',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'role_radar_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

-- Inspect:   select * from cron.job;  select * from cron.job_run_details order by start_time desc limit 20;
-- Remove:    select cron.unschedule('role-radar-hourly');
