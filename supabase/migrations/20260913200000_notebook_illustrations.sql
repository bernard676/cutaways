-- Notebook illustrations: on-demand cutaway-style diagrams generated from a notebook item's
-- learning material, either from a specific card the user picked ("manual") or auto-suggested
-- by scanning the whole note ("auto"). Same security posture as the rest of the notebook
-- feature: service-role-only insert/update, select/delete scoped to the owner, and a private
-- storage bucket path-prefixed by user id.

create type visualpedia_notebook_illustration_status as enum (
  'queued',
  'generating',
  'complete',
  'failed'
);

create table visualpedia_notebook_illustrations (
  id uuid primary key default gen_random_uuid(),
  notebook_item_id uuid not null references visualpedia_notebook_items (id) on delete cascade,
  label text not null default '',
  status visualpedia_notebook_illustration_status not null default 'queued',
  error text,
  image_storage_path text,
  created_by uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index visualpedia_notebook_illustrations_item_id_idx
  on visualpedia_notebook_illustrations (notebook_item_id);
create index visualpedia_notebook_illustrations_created_by_idx
  on visualpedia_notebook_illustrations (created_by);

create trigger visualpedia_notebook_illustrations_set_updated_at
  before update on visualpedia_notebook_illustrations
  for each row execute function visualpedia_set_updated_at();

alter table visualpedia_notebook_illustrations enable row level security;

-- No insert/update policy: only the generate-notebook-illustration Edge Function (service role)
-- creates and mutates these rows, same posture as visualpedia_notebook_items.
create policy "visualpedia_notebook_illustrations_select_own" on visualpedia_notebook_illustrations
  for select to authenticated using ((select auth.uid()) = created_by);
create policy "visualpedia_notebook_illustrations_delete_own" on visualpedia_notebook_illustrations
  for delete to authenticated using ((select auth.uid()) = created_by);

-- ---------------------------------------------------------------------------
-- storage -- private bucket, path-prefixed by owner ({userId}/{itemId}/{uuid}.png)
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('visualpedia-notebook-illustrations', 'visualpedia-notebook-illustrations', false)
on conflict (id) do nothing;

create policy "visualpedia_notebook_illustrations_bucket_select_own" on storage.objects
  for select to authenticated using (
    bucket_id = 'visualpedia-notebook-illustrations'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );
