-- Atomic fixed-window rate-limit counter for the Edge Functions.
--
-- The Edge Functions run with the service role, so auth.uid() is null inside them; the caller
-- passes the resolved user id explicitly. One statement (insert ... on conflict ... returning)
-- keeps the increment race-free. Call once per window the bucket enforces (e.g. per-hour and
-- per-day) and require every call to return true.

create or replace function visualpedia_rate_limit_hit(
  p_user           uuid,
  p_bucket         text,
  p_window_seconds integer,
  p_max            integer
) returns boolean
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  -- Start of the current fixed window (aligned to epoch).
  v_window_start timestamptz :=
    to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  v_count integer;
begin
  insert into public.visualpedia_rate_limits (user_id, bucket, window_start, count)
  values (p_user, p_bucket, v_window_start, 1)
  on conflict (user_id, bucket, window_start)
    do update set count = public.visualpedia_rate_limits.count + 1
  returning count into v_count;

  return v_count <= p_max;
end;
$$;

revoke all on function visualpedia_rate_limit_hit(uuid, text, integer, integer)
  from public, anon, authenticated;
