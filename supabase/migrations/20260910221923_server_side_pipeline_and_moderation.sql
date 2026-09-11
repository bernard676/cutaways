-- Server-side generation pipeline + moderation surface.
--
-- Context: 20260811055049_client_write_access.sql opened direct client INSERT/UPDATE on the
-- shared knowledge tables and the topic-images bucket so the RN app could run the AI pipeline
-- in-process. That shipped the provider API keys inside the client and left two holes:
--   * storage IDOR: the bucket write policies check only bucket_id, so any authenticated user
--     can overwrite any {topicId}.png (StorageService uploads with upsert: true);
--   * unbounded topic creation: visualpedia_topics_insert_authenticated is `with check (true)`.
--
-- This migration reverts client write access. The generation / chat / identify pipeline now runs
-- in Supabase Edge Functions using the service-role key (which bypasses RLS), so the knowledge
-- tables need no INSERT/UPDATE policies. It also adds the App Store compliance surface:
-- user-owned deletes (content takedown + account deletion), a rate-limit ledger, content
-- reports, and user blocks.
--
-- Reconciled against live state via the Supabase MCP on 2026-09-10 (pg_policies + storage.objects).

-- ---------------------------------------------------------------------------
-- 1. Revert client write access — the pipeline is server-side again.
-- ---------------------------------------------------------------------------
drop policy if exists "visualpedia_topics_insert_authenticated"       on visualpedia_topics;
drop policy if exists "visualpedia_topics_update_own"                 on visualpedia_topics;
drop policy if exists "visualpedia_components_insert_own_topic"       on visualpedia_components;
drop policy if exists "visualpedia_components_update_own_topic"       on visualpedia_components;
drop policy if exists "visualpedia_relationships_insert_own_topic"    on visualpedia_relationships;
drop policy if exists "visualpedia_generations_insert_own"            on visualpedia_generations;
drop policy if exists "visualpedia_generations_update_own"            on visualpedia_generations;
drop policy if exists "visualpedia_chat_messages_insert_own"          on visualpedia_chat_messages;
drop policy if exists "visualpedia_topic_images_insert_authenticated" on storage.objects;
drop policy if exists "visualpedia_topic_images_update_authenticated" on storage.objects;

-- Kept, unchanged (documented here so the target state is explicit):
--   visualpedia_topics_select_authenticated         (SELECT, using true)
--   visualpedia_components_select_authenticated     (SELECT, using true)
--   visualpedia_relationships_select_authenticated  (SELECT, using true)
--   visualpedia_generations_select_own              (SELECT, created_by = auth.uid())
--   visualpedia_chat_messages_select_own            (SELECT, user_id = auth.uid())
--   visualpedia_bookmarks_*                         (user-scoped CRUD — client still writes)
--   visualpedia_search_history_*                    (user-scoped CRUD — client still writes)
--   visualpedia_topic_images_public_read            (storage SELECT, public)

-- ---------------------------------------------------------------------------
-- 2. Let a user delete their own content (takedown + clean account deletion).
-- ---------------------------------------------------------------------------
create policy "visualpedia_topics_delete_own" on visualpedia_topics
  for delete to authenticated using ((select auth.uid()) = created_by);

create policy "visualpedia_chat_messages_delete_own" on visualpedia_chat_messages
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- 3. Rate-limit ledger. Edge Functions read/write this via the service role.
--    Keyed by (user, bucket, window_start) so a fixed-window counter is one upsert.
-- ---------------------------------------------------------------------------
create table visualpedia_rate_limits (
  user_id      uuid not null references auth.users (id) on delete cascade,
  bucket       text not null,
  window_start timestamptz not null,
  count        integer not null default 0,
  primary key (user_id, bucket, window_start)
);
alter table visualpedia_rate_limits enable row level security;
-- No policies: service-role only. (RLS on + no policy = deny-all for anon/authenticated.)

create index visualpedia_rate_limits_window_idx
  on visualpedia_rate_limits (window_start);

-- ---------------------------------------------------------------------------
-- 4. Content reports (UGC moderation — App Store guideline 1.2 / 5.6).
-- ---------------------------------------------------------------------------
create table visualpedia_content_reports (
  id          uuid primary key default gen_random_uuid(),
  topic_id    uuid references visualpedia_topics (id) on delete cascade,
  reporter_id uuid references auth.users (id) on delete set null,
  reason      text not null,
  detail      text,
  status      text not null default 'open'
                check (status in ('open', 'reviewed', 'actioned', 'dismissed')),
  created_at  timestamptz not null default now()
);
alter table visualpedia_content_reports enable row level security;

create index visualpedia_content_reports_topic_id_idx
  on visualpedia_content_reports (topic_id);
create index visualpedia_content_reports_status_idx
  on visualpedia_content_reports (status);

-- A user may file a report and see the reports they filed; nobody reads others' reports
-- through the API (moderation happens in the dashboard / service role).
create policy "visualpedia_content_reports_insert_own" on visualpedia_content_reports
  for insert to authenticated with check ((select auth.uid()) = reporter_id);
create policy "visualpedia_content_reports_select_own" on visualpedia_content_reports
  for select to authenticated using ((select auth.uid()) = reporter_id);

-- ---------------------------------------------------------------------------
-- 5. User blocks (hide a creator's content — App Store guideline 1.2).
-- ---------------------------------------------------------------------------
create table visualpedia_user_blocks (
  blocker_id uuid not null references auth.users (id) on delete cascade,
  blocked_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  constraint visualpedia_user_blocks_not_self check (blocker_id <> blocked_id)
);
alter table visualpedia_user_blocks enable row level security;

create index visualpedia_user_blocks_blocker_idx
  on visualpedia_user_blocks (blocker_id);

-- The blocker fully owns their block rows; nobody can see who blocked them.
create policy "visualpedia_user_blocks_all_own" on visualpedia_user_blocks
  for all to authenticated
  using ((select auth.uid()) = blocker_id)
  with check ((select auth.uid()) = blocker_id);
