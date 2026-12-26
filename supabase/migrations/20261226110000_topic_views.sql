-- Extra views of a topic (oblique, perspective, exploded, cutaway), drawn when a Loupe Plus subscriber asks
-- for one. Every topic keeps its isometric picture in `image_url`.
set lock_timeout = '5s';
alter table visualpedia_topics add column view_images jsonb not null default '{}'::jsonb;
reset lock_timeout;

-- Who has Loupe Plus, and until when. Nothing sells it yet: once purchases exist, only the server may write
-- here, after checking the purchase with Apple.
create table visualpedia_plus_members (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  plan       text not null check (plan in ('monthly', 'yearly')),
  expires_at timestamptz not null,
  -- Pictures drawn before this don't count toward the plan. A renewal must leave it alone.
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table visualpedia_plus_members enable row level security;
revoke all on visualpedia_plus_members from public, anon, authenticated;
grant select on visualpedia_plus_members to authenticated;
grant select, insert, update, delete on visualpedia_plus_members to service_role;
create policy "visualpedia_plus_members_select_own" on visualpedia_plus_members
  for select to authenticated using (user_id = (select auth.uid()));

-- One statement, so two views finishing at the same time can't overwrite each other.
create function visualpedia_add_topic_view(p_topic uuid, p_view text, p_url text, p_path text) returns void
  language sql set search_path = ''
as $$
  update public.visualpedia_topics t
     set view_images = t.view_images || jsonb_build_object(p_view, jsonb_build_object('url', p_url, 'storagePath', p_path))
   where t.id = p_topic;
$$;
revoke all on function visualpedia_add_topic_view(uuid, text, text, text) from public, anon, authenticated;
grant execute on function visualpedia_add_topic_view(uuid, text, text, text) to service_role;

-- The plan's pictures for this calendar month (UTC). Every picture drawn for the person counts once, whatever
-- it is: a new topic's own picture, an extra view, a redrawn one. A refused drawing isn't logged, so it is free.
-- Runs with the caller's rights: people can only count their own.
create function visualpedia_picture_allowance(p_user uuid)
  returns table (used integer, allowance integer, resets_at timestamptz)
  language sql stable set search_path = ''
as $$
  with month as (select date_trunc('month', now() at time zone 'utc') as start)
  select (select count(*)::int from public.visualpedia_api_usage u
           where u.user_id = p_user and u.kind = 'image'
             and u.created_at >= greatest(m.start at time zone 'utc',
               (select p.started_at from public.visualpedia_plus_members p where p.user_id = p_user))),
         25,
         (m.start + interval '1 month') at time zone 'utc'
    from month m;
$$;
revoke all on function visualpedia_picture_allowance(uuid) from public, anon;
grant execute on function visualpedia_picture_allowance(uuid) to authenticated, service_role;

-- Queues pictures of a topic: 'main' or a view. Somebody is waiting for each of them, so they go in line with
-- new topics, and a refused one can be asked for again straight away. Returns -1, and queues nothing, when a
-- new view would go over the monthly pictures. A topic's main picture counts too but is never refused here.
create or replace function visualpedia_enqueue_pictures(p_topic uuid, p_user uuid, p_variants text[])
  returns integer
  language plpgsql set search_path = ''
as $$
declare v_count integer;
begin
  if p_variants <> array['main'] then
    -- One at a time per person, so requests sent together can't share the last picture.
    perform pg_advisory_xact_lock(hashtextextended('pictures:' || p_user, 0));
    if not exists (select 1 from public.visualpedia_jobs
                    where status in ('queued', 'running')
                      and dedupe_key = any (select 'picture:' || p_topic || ':' || v from unnest(p_variants) v))
       and (select a.used + (select count(*) from public.visualpedia_jobs j
                              where j.user_id = p_user and j.status in ('queued', 'running')
                                and j.step in ('knowledge', 'image'))
                   + cardinality(p_variants) > a.allowance
              from public.visualpedia_picture_allowance(p_user) a) then
      return -1;
    end if;
  end if;

  insert into public.visualpedia_jobs (kind, step, priority, dedupe_key, topic_id, user_id, payload)
  select 'picture', 'image', 0, 'picture:' || p_topic || ':' || v, p_topic, p_user, jsonb_build_object('variant', v)
    from unnest(p_variants) v
  on conflict (dedupe_key) where status in ('queued', 'running') do nothing;

  select count(*) into v_count from public.visualpedia_jobs
   where topic_id = p_topic and status in ('queued', 'running');
  return v_count;
end $$;
