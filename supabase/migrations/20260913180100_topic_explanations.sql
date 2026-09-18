-- Adaptive explanations: a shared, server-populated cache of topic/component explanations at a
-- user-selected complexity level (beginner/intermediate/expert), keyed by (topic, component?,
-- level). Same posture as the knowledge graph tables: readable by any signed-in user, written
-- only by the `explain` Edge Function via the service role.

create type visualpedia_explanation_level as enum ('beginner', 'intermediate', 'expert');

create table visualpedia_topic_explanations (
  id uuid primary key default gen_random_uuid(),
  topic_id uuid not null references visualpedia_topics (id) on delete cascade,
  component_id uuid references visualpedia_components (id) on delete cascade,
  level visualpedia_explanation_level not null,
  content text not null,
  created_at timestamptz not null default now()
);

create index visualpedia_topic_explanations_topic_id_idx on visualpedia_topic_explanations (topic_id);

-- Postgres unique constraints treat NULL as distinct, so a topic-level explanation
-- (component_id is null) needs its own partial unique index alongside the component-scoped one.
create unique index visualpedia_topic_explanations_topic_level_uidx
  on visualpedia_topic_explanations (topic_id, level)
  where component_id is null;

create unique index visualpedia_topic_explanations_topic_component_level_uidx
  on visualpedia_topic_explanations (topic_id, component_id, level)
  where component_id is not null;

alter table visualpedia_topic_explanations enable row level security;

create policy "visualpedia_topic_explanations_select_authenticated" on visualpedia_topic_explanations
  for select to authenticated using (true);
