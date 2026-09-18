-- Per-user OpenAI API cost tracking (Settings → "API usage").
--
-- Every OpenAI call the Edge Functions make (text, vision, structured JSON, image generation)
-- logs one row here with the token counts the provider reported and the cost derived from them
-- (see supabase/functions/_shared/apiUsage.ts). Written only by the service role from inside the
-- Edge Functions -- no client insert policy is defined, matching the knowledge-graph convention.

create table visualpedia_api_usage (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  scope text not null,
  model text not null,
  kind text not null check (kind in ('text', 'image')),
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd numeric(12, 6) not null default 0,
  created_at timestamptz not null default now()
);

create index visualpedia_api_usage_user_id_idx on visualpedia_api_usage (user_id);
create index visualpedia_api_usage_created_at_idx on visualpedia_api_usage (created_at);

alter table visualpedia_api_usage enable row level security;

create policy "visualpedia_api_usage_select_own" on visualpedia_api_usage
  for select to authenticated using ((select auth.uid()) = user_id);

-- Per-user aggregate, read by the client directly (Settings' "API usage" section) instead of a
-- dedicated Edge Function. `security_invoker` means this runs as the querying role, so the
-- `visualpedia_api_usage_select_own` policy above still restricts the rows it can sum -- a
-- signed-in user always sees only their own total, with no extra `where user_id = ...` needed.
create view visualpedia_api_usage_summary
  with (security_invoker = true) as
  select
    user_id,
    count(*) as call_count,
    coalesce(sum(input_tokens), 0) as total_input_tokens,
    coalesce(sum(output_tokens), 0) as total_output_tokens,
    coalesce(sum(cost_usd), 0) as total_cost_usd
  from visualpedia_api_usage
  group by user_id;

grant select on visualpedia_api_usage_summary to authenticated;
