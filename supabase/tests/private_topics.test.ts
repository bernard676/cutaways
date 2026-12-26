// deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/private_topics.test.ts
// Deleting an account takes its topics and picture files with it, and nobody can list picture files.
import { rest, startDatabase } from "./fake_supabase.ts";

Deno.env.set("SUPABASE_URL", "http://supabase.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service");
let background: Promise<unknown>[] = [];
// deno-lint-ignore no-explicit-any
(globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => background.push(p) };
console.error = console.log = () => {};

const db = await startDatabase();
const api = rest(db);
let files = new Set<string>(), listingFails = false, removalsToFail = 0;
globalThis.fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname.startsWith("/rest/v1/")) return await api(url, init);
  if (url.pathname === "/auth/v1/user") {
    return Response.json({ id: new Headers(init.headers).get("authorization")!.slice(7), aud: "authenticated" });
  }
  if (url.pathname.startsWith("/auth/v1/admin/users/")) {
    await db.query("delete from auth.users where id = $1", [url.pathname.split("/").pop()]);
    return Response.json({});
  }
  const body = JSON.parse(init.body as string);
  if (url.pathname === "/storage/v1/object/list/visualpedia-topic-images") {
    if (listingFails) return Response.json({ message: "busy" }, { status: 500 });
    const names = [...files].filter((f) => f.startsWith(`${body.prefix}/`)).map((f) => ({ name: f.slice(body.prefix.length + 1) }));
    return Response.json(names.slice(body.offset, body.offset + body.limit));
  }
  if (url.pathname === "/storage/v1/object/visualpedia-topic-images" && init.method === "DELETE") {
    if (removalsToFail-- > 0) return Response.json({ message: "busy" }, { status: 500 });
    if (body.prefixes.length > 1000) throw new Error("too many files in one request");
    for (const f of body.prefixes) files.delete(f);
    return Response.json([]);
  }
  throw new Error(`unexpected request: ${url}`);
};

let handler: (r: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; };
await import("../functions/delete-account/index.ts");
const deleteAccount = async (user: string) => {
  const res = await handler(new Request("http://x", { method: "POST", headers: { Authorization: `Bearer ${user}` } }));
  await Promise.all(background); background = [];
  return res.status;
};
const one = async (sql: string, args: unknown[] = []) => Object.values((await db.query<Record<string, unknown>>(sql, args)).rows[0] ?? {})[0];
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
};
const user = async () => (await one("insert into auth.users default values returning id")) as string;
let n = 0;
const topic = async (owner: string, pictures = 2) => {
  const id = (await one("insert into visualpedia_topics (slug, title, created_by) values ($1, 'Watch', $2) returning id", [`t-${n++}`, owner])) as string;
  await db.query("update visualpedia_topics set image_storage_path = $2 where id = $1", [id, `${id}.png`]);
  files.add(`${id}.png`);
  for (let i = 0; i < pictures; i++) files.add(`${id}/${i}.webp`);
  await db.query("insert into visualpedia_components (topic_id, name) values ($1, 'Gear')", [id]);
  await db.query("insert into visualpedia_content_reports (topic_id, reporter_id, reason) values ($1, $2, 'spam')", [id, owner]);
  await db.query("insert into visualpedia_jobs (kind, step, dedupe_key, topic_id, user_id) values ('picture', 'image', $1, $2, $3)", [id, id, owner]);
  return id;
};
const topics = async (owner: string) => Number(await one("select count(*) from visualpedia_topics where created_by = $1", [owner]));

Deno.test("deleting an account deletes its topics and files, old and new, and nobody else's", async () => {
  files = new Set();
  const me = await user(), other = await user(), kept = await topic(other);
  await topic(me, 1500);
  for (let i = 0; i < 24; i++) await topic(me);
  removalsToFail = 1;
  eq(await deleteAccount(me), 200, "status");
  eq([await topics(me), await topics(other)], [0, 1], "topics");
  eq([...files].sort(), [`${kept}.png`, `${kept}/0.webp`, `${kept}/1.webp`].sort(), "files");
  for (const t of ["components", "content_reports", "jobs"]) eq(Number(await one(`select count(*) from visualpedia_${t}`)), 1, t);
});

Deno.test("more topics than one request returns", async () => {
  files = new Set();
  const me = await user();
  await db.query("insert into visualpedia_topics (slug, title, created_by, image_storage_path) select 'many-' || i, 'x', $1, 'many-' || i || '.png' from generate_series(1, 1203) i", [me]);
  for (let i = 1; i <= 1203; i++) files.add(`many-${i}.png`);
  eq([await deleteAccount(me), files.size], [200, 0], "all gone");
});

Deno.test("if the files can't be listed, nothing is deleted and the person can try again", async () => {
  files = new Set();
  const me = await user(); await topic(me);
  listingFails = true;
  eq([await deleteAccount(me), await topics(me), files.size], [500, 1, 3], "untouched");
  listingFails = false;
  eq([await deleteAccount(me), await topics(me), files.size], [200, 0, 0], "second try");
});

Deno.test("app users can't list picture files", async () => {
  await db.exec("insert into storage.objects (bucket_id, name) values ('visualpedia-topic-images', 'a/b.webp')");
  for (const role of ["anon", "authenticated"]) {
    const seen = await db.transaction(async (tx) => { await tx.exec(`set local role ${role}`); return (await tx.query("select * from storage.objects")).rows.length; });
    eq(seen, 0, role);
  }
});
