-- Topic generation as a resumable queue, a shared limit on image requests, one job per identical
-- search, and a daily spending limit for the whole app.
--
-- Before this, `generate` ran a whole topic in one background call: a busy image provider failed the
-- job at once, a stopped worker left it stuck, and identical searches each paid for their own copy.
-- Workers (`_shared/jobs.ts`) now claim one step at a time and save their progress after it.
--
-- Everything here is service-role only. RLS is on with no policies, and execute is revoked from the
-- API roles.

-- ---------------------------------------------------------------------------
-- 1. Settings: one row, editable in the SQL editor without a deploy.
-- ---------------------------------------------------------------------------
create table visualpedia_app_config (
  id                boolean primary key default true check (id),
  -- Must not exceed the OpenAI account's images-per-minute limit (20 on the lowest paid level).
  images_per_minute integer not null default 20 check (images_per_minute > 0),
  image_window      interval not null default interval '1 minute',
  -- New AI work stops for the rest of the UTC day once logged spending reaches this.
  daily_budget_usd  numeric(10, 2) not null default 25 check (daily_budget_usd >= 0),
  -- Filled in by the first worker; lets pg_cron find the run-jobs function.
  runner_url        text,
  -- Only allows starting a worker, nothing else.
  runner_secret     text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
insert into visualpedia_app_config default values;
alter table visualpedia_app_config enable row level security;

-- ---------------------------------------------------------------------------
-- 2. Jobs
-- ---------------------------------------------------------------------------
create table visualpedia_jobs (
  id           uuid primary key default gen_random_uuid(),
  -- 'generate' = a whole new topic; 'picture' = one missing picture of an existing topic.
  kind         text not null check (kind in ('generate', 'picture')),
  -- generate: knowledge -> image -> hotspots. picture: image (-> hotspots for the main picture).
  step         text not null check (step in ('knowledge', 'image', 'hotspots')),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  priority     smallint not null default 0, -- 0 = someone is waiting for it, 1 = background extra
  -- Identical work shares a key; only one active job per key can exist.
  dedupe_key   text not null,
  topic_id     uuid references visualpedia_topics (id) on delete cascade,
  user_id      uuid references auth.users (id) on delete set null,
  payload      jsonb not null default '{}'::jsonb,
  attempts     integer not null default 0, -- of the current step
  run_after    timestamptz not null default now(),
  locked_until timestamptz,
  lock_token   uuid, -- a worker that lost its lock can no longer change the job
  error        text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create unique index visualpedia_jobs_active_key_idx on visualpedia_jobs (dedupe_key)
  where status in ('queued', 'running');
create index visualpedia_jobs_due_idx on visualpedia_jobs (priority, created_at)
  where status in ('queued', 'running');
create index visualpedia_jobs_topic_id_idx on visualpedia_jobs (topic_id);
create index visualpedia_jobs_user_id_idx on visualpedia_jobs (user_id);
create index visualpedia_jobs_failed_key_idx on visualpedia_jobs (dedupe_key)
  where status = 'failed';
alter table visualpedia_jobs enable row level security;

-- One row per image request sent to the provider within the last window.
create table visualpedia_image_slots (
  id       bigint generated always as identity primary key,
  taken_at timestamptz not null default now()
);
create index visualpedia_image_slots_taken_at_idx on visualpedia_image_slots (taken_at);
alter table visualpedia_image_slots enable row level security;

-- Several generations (people) can wait on one job. `queued_since` is set while the job waits for
-- an image slot, so the app can say so instead of looking stuck.
alter table visualpedia_generations
  add column job_id uuid references visualpedia_jobs (id) on delete set null,
  add column queued_since timestamptz;
create index visualpedia_generations_job_id_idx on visualpedia_generations (job_id);

-- ---------------------------------------------------------------------------
-- 3. Starting work
-- ---------------------------------------------------------------------------

-- Creates this person's generation row and attaches it to an identical job that is still being made,
-- or to a new one. A finished topic is never reused here: "Generate new sketch" asks for another.
create function visualpedia_enqueue_generation(
  p_user uuid, p_query text, p_parent text, p_style text, p_key text
) returns uuid
  language plpgsql set search_path = ''
as $$
declare
  v_job public.visualpedia_jobs;
  v_generation uuid;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('visualpedia_generate:' || p_key));

  -- Never hand someone a topic made by a person they blocked.
  select j.* into v_job from public.visualpedia_jobs j
   where j.dedupe_key = p_key and j.kind = 'generate'
     and j.status in ('queued', 'running')
     and not exists (select 1 from public.visualpedia_user_blocks b
                      where b.blocker_id = p_user and b.blocked_id = j.user_id)
   limit 1;

  if v_job.id is null then
    -- Only a block can leave an active job with this key; give this person their own.
    if exists (select 1 from public.visualpedia_jobs
                where dedupe_key = p_key and status in ('queued', 'running')) then
      p_key := p_key || ':' || p_user;
      select j.* into v_job from public.visualpedia_jobs j
       where j.dedupe_key = p_key and j.status in ('queued', 'running');
    end if;
    if v_job.id is null then
      insert into public.visualpedia_jobs (kind, step, dedupe_key, user_id, payload)
      values ('generate', 'knowledge', p_key, p_user,
              jsonb_build_object('query', p_query, 'parentContext', p_parent, 'style', p_style))
      returning * into v_job;
    end if;
  end if;

  insert into public.visualpedia_generations
    (query, created_by, style, job_id, status, queued_since)
  values (
    p_query, p_user, p_style, v_job.id,
    (case when v_job.step = 'image' then 'image'
          when v_job.step = 'hotspots' then 'finalizing'
          else 'understanding' end)::public.visualpedia_generation_status,
    case when v_job.status = 'queued' and v_job.step = 'image' then now() end)
  returning id into v_generation;
  return v_generation;
end $$;

-- Queues missing pictures of a topic: 'main', 'style:<style>' or 'section:<style>:<orientation>'.
-- Anything already queued is left alone, and an extra the provider refused is not asked for again for a
-- day. Returns how many pictures are now queued or running.
create function visualpedia_enqueue_pictures(p_topic uuid, p_user uuid, p_variants text[])
  returns integer
  language plpgsql set search_path = ''
as $$
declare v_count integer;
begin
  insert into public.visualpedia_jobs (kind, step, priority, dedupe_key, topic_id, user_id, payload)
  select 'picture', 'image', case when v = 'main' then 0 else 1 end,
         'picture:' || p_topic || ':' || v, p_topic, p_user, jsonb_build_object('variant', v)
    from unnest(p_variants) v
   where v = 'main' or not exists (
     select 1 from public.visualpedia_jobs f
      where f.dedupe_key = 'picture:' || p_topic || ':' || v and f.status = 'failed'
        and f.updated_at > now() - interval '1 day')
  on conflict (dedupe_key) where status in ('queued', 'running') do nothing;

  select count(*) into v_count from public.visualpedia_jobs
   where topic_id = p_topic and status in ('queued', 'running');
  return v_count;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Daily spending
-- ---------------------------------------------------------------------------
create function visualpedia_budget()
  returns table (spent_usd numeric, budget_usd numeric)
  language sql stable set search_path = ''
as $$
  select coalesce((select sum(u.cost_usd) from public.visualpedia_api_usage u
                    where u.created_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'), 0),
         c.daily_budget_usd
    from public.visualpedia_app_config c;
$$;

-- ---------------------------------------------------------------------------
-- 5. Workers
-- ---------------------------------------------------------------------------

-- Hands out the next step that may run now, taking an image slot with it when it needs one.
-- Returns {"job": {...}} or {"wait_ms": n} (n is null when the queue is empty).
create function visualpedia_claim_job(p_lease_seconds integer)
  returns jsonb
  language plpgsql set search_path = ''
as $$
declare
  c        public.visualpedia_app_config;
  v_job    public.visualpedia_jobs;
  v_used   integer;
  v_free   timestamptz;
  v_extras boolean;
  v_budget boolean;
  v_next   timestamptz;
begin
  -- One claim at a time keeps the slot count exact.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('visualpedia_image_slots'));
  select * into c from public.visualpedia_app_config;

  -- A step whose worker keeps dying is given up on.
  perform public.visualpedia_fail_job(j.id, j.lock_token, 'This took too long. Try again.')
     from public.visualpedia_jobs j
    where j.status = 'running' and j.locked_until < now() and j.attempts >= 6;

  delete from public.visualpedia_image_slots where taken_at <= now() - c.image_window;
  select count(*), min(taken_at) + c.image_window into v_used, v_free from public.visualpedia_image_slots;

  -- Extras leave 30% of the slots for new topics, and stop when the day's budget is spent.
  select b.spent_usd < b.budget_usd into v_budget from public.visualpedia_budget() b;
  v_extras := v_budget and v_used < greatest(1, floor(c.images_per_minute * 0.7));

  select j.* into v_job from public.visualpedia_jobs j
   where ((j.status = 'queued' and j.run_after <= now())
          or (j.status = 'running' and j.locked_until < now()))
     and (j.step <> 'image' or (v_used < c.images_per_minute and (j.priority = 0 or v_extras)))
   order by j.priority, j.created_at
   limit 1;

  if v_job.id is not null then
    update public.visualpedia_jobs
       set status = 'running', attempts = attempts + 1, lock_token = gen_random_uuid(),
           locked_until = now() + make_interval(secs => p_lease_seconds), updated_at = now()
     where id = v_job.id
    returning * into v_job;
    if v_job.step = 'image' then
      insert into public.visualpedia_image_slots default values;
      update public.visualpedia_generations set queued_since = null where job_id = v_job.id;
    end if;
    return jsonb_build_object('job', to_jsonb(v_job));
  end if;

  select min(case when j.status = 'running' then j.locked_until else greatest(j.run_after,
             case when j.step = 'image' then coalesce(v_free, now() + interval '5 seconds') else now() end) end)
    into v_next
    from public.visualpedia_jobs j
   where j.status in ('queued', 'running') and (j.priority = 0 or v_budget);
  -- greatest() skips nulls, so the empty queue needs its own case.
  return jsonb_build_object('wait_ms', case when v_next is not null then
    greatest(250, ceil(extract(epoch from v_next - now()) * 1000)) end);
end $$;

-- Saves progress and moves to the next step. With p_keep the same worker carries on; otherwise the
-- job goes back in line. False = this worker lost its lock and must stop.
create function visualpedia_advance_job(
  p_job uuid, p_token uuid, p_step text, p_topic uuid, p_payload jsonb, p_keep boolean, p_lease_seconds integer
) returns boolean
  language plpgsql set search_path = ''
as $$
begin
  update public.visualpedia_jobs
     set step = p_step, payload = p_payload, topic_id = coalesce(p_topic, topic_id),
         status = case when p_keep then 'running' else 'queued' end,
         attempts = case when p_keep then 1 else 0 end,
         lock_token = case when p_keep then lock_token end,
         locked_until = case when p_keep then now() + make_interval(secs => p_lease_seconds) end,
         run_after = now(), error = null, updated_at = now()
   where id = p_job and lock_token = p_token and status = 'running';
  if not found then return false; end if;

  update public.visualpedia_generations
     set status = (case p_step when 'image' then 'image' when 'hotspots' then 'finalizing'
                               else 'knowledge' end)::public.visualpedia_generation_status,
         queued_since = case when p_step = 'image' and not p_keep then now() end
   where job_id = p_job and status not in ('complete', 'failed');
  return true;
end $$;

-- Puts a step back in line after a temporary problem.
create function visualpedia_retry_job(p_job uuid, p_token uuid, p_delay_seconds integer, p_error text)
  returns boolean
  language plpgsql set search_path = ''
as $$
begin
  update public.visualpedia_jobs
     set status = 'queued', lock_token = null, locked_until = null, error = p_error,
         run_after = now() + make_interval(secs => p_delay_seconds), updated_at = now()
   where id = p_job and lock_token = p_token and status = 'running';
  if not found then return false; end if;
  update public.visualpedia_generations set queued_since = now()
   where job_id = p_job and status = 'image';
  return true;
end $$;

create function visualpedia_fail_job(p_job uuid, p_token uuid, p_error text)
  returns boolean
  language plpgsql set search_path = ''
as $$
begin
  update public.visualpedia_jobs
     set status = 'failed', lock_token = null, locked_until = null, error = p_error, updated_at = now()
   where id = p_job and lock_token = p_token and status = 'running';
  if not found then return false; end if;
  update public.visualpedia_generations set status = 'failed', error = p_error, queued_since = null
   where job_id = p_job and status not in ('complete', 'failed');
  return true;
end $$;

-- Finishes a job, tells everyone waiting on it, and queues the background extras.
create function visualpedia_finish_job(p_job uuid, p_token uuid, p_extras text[])
  returns boolean
  language plpgsql set search_path = ''
as $$
declare v_job public.visualpedia_jobs;
begin
  update public.visualpedia_jobs
     set status = 'done', lock_token = null, locked_until = null, error = null, updated_at = now(),
         payload = payload - 'knowledge'
   where id = p_job and lock_token = p_token and status = 'running'
  returning * into v_job;
  if v_job.id is null then return false; end if;
  update public.visualpedia_generations
     set status = 'complete', topic_id = v_job.topic_id, queued_since = null
   where job_id = p_job and status not in ('complete', 'failed');
  if cardinality(p_extras) > 0 then
    perform public.visualpedia_enqueue_pictures(v_job.topic_id, v_job.user_id, p_extras);
  end if;
  return true;
end $$;

-- An image slot for requests that don't go through the queue (a section the user is waiting for,
-- a regenerate, a notebook illustration).
create function visualpedia_take_image_slot() returns boolean
  language plpgsql set search_path = ''
as $$
declare c public.visualpedia_app_config;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('visualpedia_image_slots'));
  select * into c from public.visualpedia_app_config;
  delete from public.visualpedia_image_slots where taken_at <= now() - c.image_window;
  if (select count(*) from public.visualpedia_image_slots) >= c.images_per_minute then return false; end if;
  insert into public.visualpedia_image_slots default values;
  return true;
end $$;

-- Adds one picture to a topic in a single statement, so two workers finishing at the same time can't
-- overwrite each other's entry. p_orientation is null for a style's own picture.
create function visualpedia_add_topic_picture(
  p_topic uuid, p_style text, p_orientation text, p_url text, p_path text, p_primary boolean
) returns void
  language sql set search_path = ''
as $$
  update public.visualpedia_topics t set
    style_images = case when p_orientation is null
      then t.style_images || jsonb_build_object(p_style, jsonb_build_object('url', p_url, 'storagePath', p_path))
      else t.style_images end,
    cross_section_images = case when p_orientation is null then t.cross_section_images
      else t.cross_section_images || jsonb_build_object(p_style,
        coalesce(t.cross_section_images -> p_style, '{}'::jsonb)
          || jsonb_build_object(p_orientation, jsonb_build_object('url', p_url, 'storagePath', p_path))) end,
    image_url = case when p_primary then p_url else t.image_url end,
    image_storage_path = case when p_primary then p_path else t.image_storage_path end,
    image_style = case when p_primary then p_style else t.image_style end
  where t.id = p_topic;
$$;

-- ---------------------------------------------------------------------------
-- 6. Access: service role only
-- ---------------------------------------------------------------------------
revoke all on visualpedia_app_config, visualpedia_jobs, visualpedia_image_slots from public, anon, authenticated;
grant select, insert, update, delete
  on visualpedia_app_config, visualpedia_jobs, visualpedia_image_slots to service_role;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in (
              'visualpedia_enqueue_generation', 'visualpedia_enqueue_pictures', 'visualpedia_budget',
              'visualpedia_claim_job', 'visualpedia_advance_job', 'visualpedia_retry_job',
              'visualpedia_fail_job', 'visualpedia_finish_job', 'visualpedia_take_image_slot',
              'visualpedia_add_topic_picture')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
