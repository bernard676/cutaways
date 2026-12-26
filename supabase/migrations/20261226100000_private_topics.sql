-- Topics are private: a person sees and pays for only their own. Nothing made for one person (text,
-- pictures, explanations) is reused for another (decided 2026-12-26, see Loupe/docs/PRICING.md).
--
-- Deploy the Edge Functions right after this: they skip the read policies, so they check the owner
-- themselves (`requireOwnTopic`).
set lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- 1. Reading
-- ---------------------------------------------------------------------------
-- Components, relationships and explanations look the topic up under this policy, so they follow it, and
-- so do search, bookmarks and history.
alter policy "visualpedia_topics_select_authenticated" on visualpedia_topics
  using (hidden_at is null and created_by = (select auth.uid()));

-- The bucket is public, so a picture opens from its link without any policy. This one also let anybody
-- list every file in it. Links can't be guessed, but they could be listed.
drop policy if exists "visualpedia_topic_images_public_read" on storage.objects;

-- ---------------------------------------------------------------------------
-- 2. Deleting an account deletes its topics (`delete-account` removes the picture files)
-- ---------------------------------------------------------------------------
alter table visualpedia_topics
  drop constraint visualpedia_topics_created_by_fkey,
  add constraint visualpedia_topics_created_by_fkey
    foreign key (created_by) references auth.users (id) on delete cascade;
-- Otherwise a topic still being made would be finished for nobody.
alter table visualpedia_jobs
  drop constraint visualpedia_jobs_user_id_fkey,
  add constraint visualpedia_jobs_user_id_fkey
    foreign key (user_id) references auth.users (id) on delete cascade;

reset lock_timeout;

-- ---------------------------------------------------------------------------
-- 3. Making topics
-- ---------------------------------------------------------------------------
-- Creates this person's generation row and attaches it to their own identical job if one is still being
-- made (a double tap, a second phone), or to a new one. Other people's jobs are never joined.
create or replace function visualpedia_enqueue_generation(
  p_user uuid, p_query text, p_parent text, p_style text, p_key text
) returns uuid
  language plpgsql set search_path = ''
as $$
declare
  v_job public.visualpedia_jobs;
  v_generation uuid;
begin
  p_key := p_key || ':' || p_user;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('visualpedia_generate:' || p_key));

  select j.* into v_job from public.visualpedia_jobs j
   where j.dedupe_key = p_key and j.status in ('queued', 'running');
  if v_job.id is null then
    insert into public.visualpedia_jobs (kind, step, dedupe_key, user_id, payload)
    values ('generate', 'knowledge', p_key, p_user,
            jsonb_build_object('query', p_query, 'parentContext', p_parent, 'style', p_style))
    returning * into v_job;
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

-- ---------------------------------------------------------------------------
-- 4. Reports
-- ---------------------------------------------------------------------------
-- Only the owner can open a topic, so only the owner can report it: hiding it after three people did can
-- no longer happen. A topic is still hidden by hand with `visualpedia_hide_topic`.
create or replace function visualpedia_file_report(p_topic uuid, p_user uuid, p_reason text, p_detail text)
  returns jsonb
  language plpgsql set search_path = ''
as $$
declare
  v_title  text;
  v_report uuid;
begin
  select t.title into v_title from public.visualpedia_topics t where t.id = p_topic;
  if not found then return null; end if;

  insert into public.visualpedia_content_reports (topic_id, reporter_id, reason, detail)
  values (p_topic, p_user, p_reason, p_detail)
  on conflict (topic_id, reporter_id) where status = 'open' do nothing
  returning id into v_report;
  return jsonb_build_object('reportId', v_report, 'title', v_title);
end $$;

create or replace function visualpedia_restore_topic(p_topic uuid) returns text
  language plpgsql set search_path = ''
as $$
begin
  update public.visualpedia_topics set hidden_at = null where id = p_topic;
  if not found then raise exception 'No topic with that id'; end if;
  update public.visualpedia_content_reports set status = 'dismissed' where topic_id = p_topic and status = 'open';
  return 'Visible to its owner.';
end $$;
