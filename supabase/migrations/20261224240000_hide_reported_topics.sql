-- Hides a topic once three different people have an open report on it, until someone reviews it.
--
-- Hiding lives in the read policies, so search, bookmarks, history and old links all follow it. The
-- Edge Functions use the service role, which skips policies: they call `requireVisibleTopic`.
-- To act on a report, run one of these in the SQL editor:
--   select visualpedia_hide_topic('<topic id>');      -- take it down (reports: actioned)
--   select visualpedia_restore_topic('<topic id>');   -- it is fine (reports: dismissed)

alter table visualpedia_topics add column hidden_at timestamptz;
comment on column visualpedia_topics.hidden_at is
  'When the topic was hidden, by reports or by hand. Null = visible.';

alter policy "visualpedia_topics_select_authenticated" on visualpedia_topics using (hidden_at is null);
-- The inner select obeys the policy above, so a hidden topic's parts go with it.
alter policy "visualpedia_components_select_authenticated" on visualpedia_components
  using (exists (select 1 from visualpedia_topics t where t.id = topic_id));
alter policy "visualpedia_relationships_select_authenticated" on visualpedia_relationships
  using (exists (select 1 from visualpedia_topics t where t.id = topic_id));
alter policy "visualpedia_topic_explanations_select_authenticated" on visualpedia_topic_explanations
  using (exists (select 1 from visualpedia_topics t where t.id = topic_id));

-- Reports only come in through `report-content`, which limits and checks them.
drop policy "visualpedia_content_reports_insert_own" on visualpedia_content_reports;

-- One open report per person and topic: repeats neither count twice nor send another email.
update visualpedia_content_reports r set status = 'dismissed'
where r.status = 'open' and exists (
  select 1 from visualpedia_content_reports older
  where older.topic_id = r.topic_id and older.reporter_id = r.reporter_id and older.status = 'open'
    and (older.created_at, older.id) < (r.created_at, r.id));
create unique index visualpedia_content_reports_one_open_uidx
  on visualpedia_content_reports (topic_id, reporter_id) where status = 'open';

-- Null when the topic doesn't exist. `reportId` is null when this person's report is already open.
create function visualpedia_file_report(p_topic uuid, p_user uuid, p_reason text, p_detail text)
  returns jsonb
  language plpgsql set search_path = ''
as $$
declare
  hide_at constant integer := 3;
  topic   record;
  report  uuid;
  people  integer;
begin
  -- The lock makes simultaneous reports count each other.
  select t.title, t.hidden_at into topic
  from public.visualpedia_topics t where t.id = p_topic for no key update;
  if not found then return null; end if;

  insert into public.visualpedia_content_reports (topic_id, reporter_id, reason, detail)
  values (p_topic, p_user, p_reason, p_detail)
  on conflict (topic_id, reporter_id) where status = 'open' do nothing
  returning id into report;

  select count(distinct r.reporter_id) into people
  from public.visualpedia_content_reports r where r.topic_id = p_topic and r.status = 'open';

  if topic.hidden_at is null and people >= hide_at then
    update public.visualpedia_topics set hidden_at = now() where id = p_topic;
    topic.hidden_at := now();
  end if;

  return jsonb_build_object('reportId', report, 'title', topic.title, 'people', people,
    'hidden', topic.hidden_at is not null);
end $$;

create function visualpedia_hide_topic(p_topic uuid) returns text
  language plpgsql set search_path = ''
as $$
begin
  update public.visualpedia_topics set hidden_at = coalesce(hidden_at, now()) where id = p_topic;
  if not found then raise exception 'No topic with that id'; end if;
  update public.visualpedia_content_reports set status = 'actioned' where topic_id = p_topic and status = 'open';
  return 'Hidden. Nobody can open it.';
end $$;

create function visualpedia_restore_topic(p_topic uuid) returns text
  language plpgsql set search_path = ''
as $$
begin
  update public.visualpedia_topics set hidden_at = null where id = p_topic;
  if not found then raise exception 'No topic with that id'; end if;
  update public.visualpedia_content_reports set status = 'dismissed' where topic_id = p_topic and status = 'open';
  return 'Visible to everyone.';
end $$;

revoke all on function visualpedia_file_report(uuid, uuid, text, text), visualpedia_hide_topic(uuid),
  visualpedia_restore_topic(uuid) from public, anon, authenticated;
grant execute on function visualpedia_file_report(uuid, uuid, text, text), visualpedia_hide_topic(uuid),
  visualpedia_restore_topic(uuid) to service_role;
