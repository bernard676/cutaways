-- Account deletion failed for everyone: "update or delete on table users violates foreign key
-- constraint profiles_id_fkey on table profiles". Every sign-up gets a row in public.profiles (made by
-- the bash app's on_auth_user_created trigger), and that row blocked deleting the login. The links
-- between bash's own tables would have blocked it next.
--
-- Loupe and bash share accounts, so deleting one deletes the person's bash data too (decided
-- 2026-12-24). This brings the live links in line with bash's own app_schema.sql:
--   * a required link: the row goes with what it points to (a host's events, an event's guests, ...)
--   * an optional link: the row stays and the link is cleared (a reply to a deleted message, ...)
--   * except event_stories.media_id: a photo story must have its photo (event_stories_body_or_media),
--     so clearing the link would make the whole deletion fail. The story goes with the photo.
-- Nothing is deleted by running this. Loupe's own visualpedia_* tables are already right.
set lock_timeout = '5s';

do $$
declare
  fk record;
  leftover int;
begin
  for fk in
    select c.conrelid::regclass as tbl, c.conname, pg_get_constraintdef(c.oid) as def,
           bool_and(a.attnotnull) as required
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.contype = 'f' and c.confdeltype = 'a'
      and c.connamespace = 'public'::regnamespace
      and not starts_with(c.conrelid::regclass::text, 'visualpedia_')
    group by c.oid, c.conrelid, c.conname
  loop
    execute 'alter table ' || fk.tbl || ' drop constraint ' || quote_ident(fk.conname)
      || ', add constraint ' || quote_ident(fk.conname) || ' ' || fk.def || ' on delete '
      || case when fk.required or fk.conname = 'event_stories_media_id_fkey' then 'cascade' else 'set null' end;
  end loop;

  -- bash's tables aren't made by this repo, so a fresh database may not have them.
  select count(*) into leftover from pg_constraint c
  where c.contype = 'f' and c.confdeltype in ('a', 'r')
    and c.confrelid in ('auth.users'::regclass, to_regclass('public.profiles'))
    and c.connamespace = 'public'::regnamespace;
  if leftover > 0 then
    raise exception using message = leftover || ' links still block deleting an account';
  end if;
end $$;

reset lock_timeout;
