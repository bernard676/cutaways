-- Per-user, per-scope breakdown of API cost, for Settings' "API usage" detail view (tapping the
-- total shows a breakdown by feature: chat, image generation, repair guides, etc).
-- Same security_invoker + RLS-inherited-from-base-table pattern as visualpedia_api_usage_summary
-- (20260918200000_api_usage_tracking.sql) -- see that migration's comment for why this is safe
-- to query with no explicit `where user_id = ...`.
create view visualpedia_api_usage_by_scope
  with (security_invoker = true) as
  select
    user_id,
    scope,
    kind,
    count(*) as call_count,
    coalesce(sum(input_tokens), 0) as total_input_tokens,
    coalesce(sum(output_tokens), 0) as total_output_tokens,
    coalesce(sum(cost_usd), 0) as total_cost_usd
  from visualpedia_api_usage
  group by user_id, scope, kind;

grant select on visualpedia_api_usage_by_scope to authenticated;
