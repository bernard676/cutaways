// Runs the real migrations in an in-process Postgres (PGlite) and answers the HTTP calls supabase-js
// makes, so the Edge Function code under test is exactly what gets deployed. OpenAI is faked.
import { PGlite } from "npm:@electric-sql/pglite@0.6.4";

const STUBS = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema storage; create schema extensions; create schema cron; create schema net;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text, owner uuid);
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql as $$ select string_to_array(name, '/') $$;
  create publication supabase_realtime;
  create function cron.schedule(a text, b text, c text) returns bigint language sql as $$ select 1::bigint $$;
  create table net.calls (url text);
  create function net.http_post(url text, headers jsonb, body jsonb) returns bigint language sql
    as $$ insert into net.calls values (url); select 1::bigint $$;
  -- pgvector is not loaded; embeddings are not under test.
  create function public.fake_distance(text, text) returns float8 language sql immutable as $$ select 0::float8 $$;
  create operator public.<=> (leftarg = text, rightarg = text, function = public.fake_distance);
  grant usage on schema public, auth, storage to anon, authenticated, service_role;
  grant select on storage.objects to anon, authenticated;`;

export async function startDatabase(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(STUBS);
  const dir = new URL("../migrations/", import.meta.url);
  const files = [...Deno.readDirSync(dir)].map((f) => f.name).filter((f) => f.endsWith(".sql") && !f.includes("related_topics_rpc")).sort();
  for (const f of files) {
    if (f.includes("_job_queue.sql")) {
      // Older tables were exposed by Supabase's former defaults; the new ones must grant for themselves.
      await db.exec("grant all on all tables in schema public to service_role, authenticated, anon; grant execute on all functions in schema public to service_role;");
    }
    const sql = Deno.readTextFileSync(new URL(f, dir))
      .replace(/create extension[^;]*;/gi, "").replace(/vector\(1536\)/g, "text")
      .replace(/create index[^;]*using hnsw[^;]*;/gi, "");
    try {
      await db.exec(sql);
    } catch (e) {
      throw new Error(`${f}: ${e}`);
    }
  }
  return db;
}

// Database functions that answer with rows instead of one value.
const RETURNS_ROWS = ["visualpedia_budget", "visualpedia_picture_allowance"];

const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
function where(params: URLSearchParams): string {
  const out: string[] = [];
  for (const [col, raw] of params) {
    if (["select", "order", "limit", "offset", "columns", "on_conflict"].includes(col)) continue;
    const not = raw.startsWith("not.");
    const [, op, val] = (not ? raw.slice(4) : raw).match(/^(\w+)\.(.*)$/s)!;
    const list = () => val.slice(1, -1).split(",").map((v) => lit(v.replaceAll('"', ""))).join(",");
    const sql = op === "eq" ? `"${col}"::text = ${lit(val)}` : op === "is" ? `"${col}" is ${val}`
      : op === "in" ? `"${col}"::text in (${list()})` : op === "lt" ? `"${col}" < ${lit(val)}` : null;
    if (!sql) throw new Error(`fake PostgREST: ${col}=${raw}`);
    out.push(not ? `not (${sql})` : sql);
  }
  return out.length ? ` where ${out.join(" and ")}` : "";
}

export function rest(db: PGlite) {
  return async (url: URL, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers), method = init.method ?? "GET";
    const path = url.pathname.replace("/rest/v1/", "");
    const body = init.body ? JSON.parse(init.body as string) : null;
    let sql: string, args: unknown[] = [];
    if (path.startsWith("rpc/")) {
      const fn = path.slice(4), names = Object.keys(body ?? {});
      const table = RETURNS_ROWS.includes(fn);
      const { rows: types } = await db.query<{ n: string; t: string }>(
        `select unnest(proargnames[1:pronargs]) n, unnest(string_to_array(oidvectortypes(proargtypes), ', ')) t from pg_proc where proname = $1`, [fn]);
      const cast = (n: string) => types.find((r) => r.n === n)!.t;
      args = names.map((n) => cast(n) === "jsonb" && body[n] !== null ? JSON.stringify(body[n]) : body[n]);
      const call = `public.${fn}(${names.map((n, i) => `${n} => $${i + 1}::${cast(n)}`).join(",")})`;
      sql = table ? `select * from ${call}` : `select ${call} as v`;
    } else {
      const cols = url.searchParams.get("select") || "*";
      const lim = url.searchParams.get("limit"), off = url.searchParams.get("offset"), order = url.searchParams.get("order");
      const w = where(url.searchParams), ret = headers.get("prefer")?.includes("return=representation") ? ` returning ${cols}` : "";
      if (method === "GET") {
        sql = `select ${cols} from ${path}${w}${order ? ` order by ${order.replace(/\.(asc|desc).*/, " $1")}` : ""}${lim ? ` limit ${lim}` : ""}${off ? ` offset ${off}` : ""}`;
      } else if (method === "POST") {
        const rows = Array.isArray(body) ? body : [body], keys = Object.keys(rows[0]).map((k) => `"${k}"`).join(",");
        sql = `insert into ${path} (${keys}) select ${keys} from jsonb_populate_recordset(null::${path}, $1::jsonb)${ret}`;
        args = [JSON.stringify(rows)];
      } else if (method === "PATCH") {
        const keys = Object.keys(body).map((k) => `"${k}" = r."${k}"`).join(",");
        sql = `update ${path} set ${keys} from jsonb_populate_record(null::${path}, $1::jsonb) r${w.replaceAll('"id"', `${path}."id"`).replaceAll('"status"', `${path}."status"`).replaceAll('"job_id"', `${path}."job_id"`).replaceAll('"runner_url"', `${path}."runner_url"`)}${ret}`;
        args = [JSON.stringify(body)];
      } else sql = `delete from ${path}${w}${ret}`;
    }
    try {
      const rows = await db.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        return (await tx.query<Record<string, unknown>>(sql, args)).rows;
      });
      // deno-lint-ignore no-explicit-any
      let out: any = path.startsWith("rpc/") && !RETURNS_ROWS.includes(path.slice(4)) ? rows[0]?.v ?? null : rows;
      if (headers.get("accept")?.includes("pgrst.object")) {
        if (out.length !== 1) return Response.json({ message: "not one row", code: "PGRST116", details: `Results contain ${out.length} rows` }, { status: 406 });
        out = out[0];
      }
      return Response.json(out);
    } catch (e) {
      return Response.json({ message: String(e), sql }, { status: 400 });
    }
  };
}
