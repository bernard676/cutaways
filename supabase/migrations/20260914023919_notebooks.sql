-- Notebooks: "upload -> learning experience". A user-owned container (visualpedia_notebooks)
-- holding uploaded/pasted source material (visualpedia_notebook_items), each processed
-- server-side (process-notebook-upload Edge Function, service role) into structured
-- `learning_material` jsonb.
--
-- Security posture mirrors the server-side pipeline hardening in
-- 20260910221923_server_side_pipeline_and_moderation.sql:
--   - visualpedia_notebooks is a private user container (like bookmarks) -- full CRUD scoped
--     to created_by.
--   - visualpedia_notebook_items is only ever created/updated by the service role (like
--     topics/components/generations) -- the client has select/delete only, never insert/update,
--     so it can never forge a "complete" status or fake learning_material.
--   - The storage bucket is NOT public (unlike visualpedia-topic-images), and objects are
--     scoped by a per-user path prefix, not just bucket_id -- the bucket-only check on the old
--     topic-images write policy was a real IDOR (any authenticated user could overwrite any
--     other user's object); do not repeat that here.

create type visualpedia_notebook_source_type as enum ('pdf', 'image', 'text');

create type visualpedia_notebook_item_status as enum (
  'queued',
  'extracting',
  'structuring',
  'complete',
  'failed'
);

-- ---------------------------------------------------------------------------
-- visualpedia_notebooks
-- ---------------------------------------------------------------------------
create table visualpedia_notebooks (
  id uuid primary key default gen_random_uuid(),
  title text not null default 'Untitled notebook',
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index visualpedia_notebooks_created_by_idx on visualpedia_notebooks (created_by);

create trigger visualpedia_notebooks_set_updated_at before update on visualpedia_notebooks
  for each row execute function visualpedia_set_updated_at();

-- ---------------------------------------------------------------------------
-- visualpedia_notebook_items
-- ---------------------------------------------------------------------------
create table visualpedia_notebook_items (
  id uuid primary key default gen_random_uuid(),
  notebook_id uuid not null references visualpedia_notebooks (id) on delete cascade,
  source_type visualpedia_notebook_source_type not null,
  original_filename text,
  storage_path text,
  status visualpedia_notebook_item_status not null default 'queued',
  error text,
  -- { title, summary, keyConcepts: [{term, definition}], sections: [{heading, content}],
  --   flashcards: [{question, answer}] } -- see supabase/functions/_shared/learningMaterial.ts
  learning_material jsonb,
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index visualpedia_notebook_items_notebook_id_idx on visualpedia_notebook_items (notebook_id);
create index visualpedia_notebook_items_created_by_idx on visualpedia_notebook_items (created_by);

create trigger visualpedia_notebook_items_set_updated_at before update on visualpedia_notebook_items
  for each row execute function visualpedia_set_updated_at();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table visualpedia_notebooks enable row level security;
alter table visualpedia_notebook_items enable row level security;

create policy "visualpedia_notebooks_select_own" on visualpedia_notebooks
  for select to authenticated using ((select auth.uid()) = created_by);
create policy "visualpedia_notebooks_insert_own" on visualpedia_notebooks
  for insert to authenticated with check ((select auth.uid()) = created_by);
create policy "visualpedia_notebooks_update_own" on visualpedia_notebooks
  for update to authenticated using ((select auth.uid()) = created_by);
create policy "visualpedia_notebooks_delete_own" on visualpedia_notebooks
  for delete to authenticated using ((select auth.uid()) = created_by);

-- No insert/update policy: only the process-notebook-upload Edge Function (service role)
-- creates and mutates these rows, exactly like visualpedia_generations.
create policy "visualpedia_notebook_items_select_own" on visualpedia_notebook_items
  for select to authenticated using ((select auth.uid()) = created_by);
create policy "visualpedia_notebook_items_delete_own" on visualpedia_notebook_items
  for delete to authenticated using ((select auth.uid()) = created_by);

-- ---------------------------------------------------------------------------
-- storage -- private bucket, path-prefixed by uploader ({userId}/{notebookId}/{filename})
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('visualpedia-notebook-uploads', 'visualpedia-notebook-uploads', false)
on conflict (id) do nothing;

create policy "visualpedia_notebook_uploads_select_own" on storage.objects
  for select to authenticated using (
    bucket_id = 'visualpedia-notebook-uploads'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

create policy "visualpedia_notebook_uploads_insert_own" on storage.objects
  for insert to authenticated with check (
    bucket_id = 'visualpedia-notebook-uploads'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

create policy "visualpedia_notebook_uploads_delete_own" on storage.objects
  for delete to authenticated using (
    bucket_id = 'visualpedia-notebook-uploads'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );
