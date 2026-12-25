-- Safety net for the job queue: once a minute, restart workers if work is due and clean up.
-- Normally `generate` and the workers themselves keep the queue moving; this covers the case where
-- every worker was stopped.
create extension if not exists pg_cron;
create extension if not exists pg_net;

create function visualpedia_wake_workers() returns void
  language plpgsql set search_path = ''
as $$
declare
  c     public.visualpedia_app_config;
  v_due integer;
begin
  select * into c from public.visualpedia_app_config;

  -- Generations from before the queue existed (or whose job was deleted) can never finish.
  update public.visualpedia_generations set status = 'failed', error = 'This took too long. Try again.'
   where job_id is null and status not in ('complete', 'failed') and created_at < now() - interval '1 hour';
  delete from public.visualpedia_jobs
   where status in ('done', 'failed') and updated_at < now() - interval '7 days';

  select count(*) into v_due from public.visualpedia_jobs
   where ((status = 'queued' and run_after <= now()) or (status = 'running' and locked_until < now()))
     -- Extras stay put once the day's budget is spent.
     and (priority = 0 or (select b.spent_usd < b.budget_usd from public.visualpedia_budget() b));
  if v_due = 0 or c.runner_url is null then return; end if;

  perform net.http_post(
    url := c.runner_url,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-runner-secret', c.runner_secret),
    body := '{}'::jsonb)
    from generate_series(1, least(v_due, ceil(c.images_per_minute / 3.0)::integer));
end $$;
revoke all on function visualpedia_wake_workers() from public, anon, authenticated;

select cron.schedule('visualpedia-wake-workers', '* * * * *', 'select public.visualpedia_wake_workers()');
