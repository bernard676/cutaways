// deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/jobs.test.ts
// Each test stands alone, so `--filter <words>` in separate processes runs them side by side.
import { rest, startDatabase } from "./fake_supabase.ts";

Deno.env.set("SUPABASE_URL", "http://supabase.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service");
Deno.env.set("OPENAI_API_KEY", "test");
const background = new Set<Promise<unknown>>();
// deno-lint-ignore no-explicit-any
(globalThis as any).EdgeRuntime = {
  waitUntil: (p: Promise<unknown>) => { background.add(p); p.finally(() => background.delete(p)); },
};
const quiet = { error: console.error, warn: console.warn };
console.error = console.warn = () => {};

const { runJobs, ensureTopicImage } = await import("../functions/_shared/jobs.ts");
const { supabaseAdmin } = await import("../functions/_shared/supabaseAdmin.ts");
const { generationKey } = await import("../functions/_shared/slug.ts");
const { enforce } = await import("../functions/_shared/rateLimit.ts");

const db = await startDatabase();
const api = rest(db);
const sent = { knowledge: 0, images: [] as number[], hotspots: 0 };
let prompts: string[] = [];
let imageReply: () => Response | Promise<Response>;
let knowledgeReply: () => Response | Promise<Response>;
const PIXEL = btoa("fake webp");
const goodImage = () => Response.json({ data: [{ b64_json: PIXEL }], usage: { input_tokens: 500, output_tokens: 1300 } });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const toolCall = (input: unknown) => Response.json({
  output: [{ type: "function_call", arguments: JSON.stringify(input) }], usage: { input_tokens: 10, output_tokens: 10 },
});
const goodKnowledge = () => toolCall({
  title: "Mechanical Watch", slug: "mechanical-watch", description: "d", domain: "x", overview: "o",
  materials: [], construction: [], science: { principle: "", formula: "", formulaNote: "" }, failureModes: [],
  sources: [], relatedTopicSlugs: [], flow: [], howItWorks: "h", imagePrompt: "p",
  components: [{ name: "Gear", description: "d", does: "x", why: "y", materials: [] }, { name: "Spring", description: "d", does: "x", why: "y", materials: [] }],
  relationships: [{ from: "Gear", to: "Spring", type: "powers", description: "" }],
});
globalThis.fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname.startsWith("/rest/v1/")) return api(url, init);
  if (url.pathname.startsWith("/storage/v1/")) {
    return (init.method ?? "GET") === "GET" ? new Response("fake webp") : Response.json({ Key: "k", Id: "i" });
  }
  if (url.pathname === "/functions/v1/run-jobs") {
    EdgeRuntime.waitUntil(runJobs(supabaseAdmin()));
    return new Response(null, { status: 202 });
  }
  await pause(5 + Math.random() * 20);
  if (url.pathname === "/v1/images/generations") {
    const b = JSON.parse(init.body as string);
    if (b.output_format !== "webp") throw new Error("expected webp");
    prompts.push(b.prompt);
    sent.images.push(performance.now());
    return imageReply();
  }
  const body = JSON.parse(init.body as string);
  if (body.tools) { sent.knowledge++; return knowledgeReply(); }
  sent.hotspots++;
  return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: '{"boxes":[{"name":"Gear","x":0.1,"y":0.1,"width":0.2,"height":0.2}]}' }] }] });
};
// deno-lint-ignore no-explicit-any
declare const EdgeRuntime: any;

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await db.query<T>(sql, args)).rows;
const one = async (sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0];
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
};
const ok = (v: unknown, what: string) => { if (!v) throw new Error(what); };
const user = async () => (await one("insert into auth.users default values returning id")) as string;
const search = async (u: string, query: string, key = query) => {
  const { data, error } = await supabaseAdmin().rpc("visualpedia_enqueue_generation", { p_user: u, p_query: query, p_parent: null, p_style: "infographic", p_key: key });
  if (error) throw error;
  return data as string;
};
const settle = async () => {
  for (let i = 0; i < 400; i++) {
    while (background.size) await Promise.all([...background]);
    if (!await one("select count(*)::int from visualpedia_jobs where status in ('queued','running')")) return;
    await runJobs(supabaseAdmin());
  }
  throw new Error("queue never emptied");
};
const reset = async (perWindow = 1000, window = "1 second") => {
  await db.exec(`truncate visualpedia_jobs, visualpedia_generations, visualpedia_topics, visualpedia_image_slots, visualpedia_api_usage, visualpedia_rate_limits, auth.users cascade;
    update visualpedia_app_config set images_per_minute = ${perWindow}, image_window = '${window}', daily_budget_usd = 1000`);
  sent.knowledge = 0; sent.images = []; sent.hotspots = 0;
  imageReply = goodImage; knowledgeReply = goodKnowledge;
};
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, sanitizeOps: false, sanitizeResources: false, fn: async () => { await reset(); await fn(); } });

test("a topic is made, with its parts located and one picture", async () => {
  const g = await search(await user(), "watch");
  await runJobs(supabaseAdmin()); await settle();
  const [row] = await q("select status, topic_id, error from visualpedia_generations where id = $1", [g]);
  eq(row.status, "complete", "status"); eq(row.error, null, "error");
  const [t] = await q("select * from visualpedia_topics where id = $1", [row.topic_id]) as any[];
  ok(t.image_url.endsWith(".webp"), "main picture"); eq(Object.keys(t.style_images), ["infographic"], "styles"); eq(t.cross_section_images, {}, "sections");
  eq(t.style_images.infographic.url, t.image_url, "primary url");
  eq(await one("select count(*)::int from visualpedia_components where metadata ? 'bbox'"), 1, "hotspots");
  eq(await one("select count(*)::int from visualpedia_relationships"), 1, "relationships");
  eq([sent.knowledge, sent.images.length, sent.hotspots], [1, 1, 1], "calls");
});

test("100 people at once: everyone gets a topic and the image limit holds", async () => {
  await reset(20, "1 second");
  const people = await Promise.all(Array.from({ length: 100 }, user));
  await Promise.all(people.map((u, i) => search(u, `topic ${i}`)));
  for (let i = 0; i < 30; i++) EdgeRuntime.waitUntil(runJobs(supabaseAdmin()));
  let waiting = 0;
  for (let i = 0; i < 8; i++) {
    await pause(500);
    waiting = Math.max(waiting, await one("select count(*)::int from visualpedia_generations where queued_since is not null") as number);
  }
  await settle();
  eq(await q("select status::text, count(*)::int n from visualpedia_generations group by 1"), [{ status: "complete", n: 100 }], "results");
  eq(sent.images.length, 100, "pictures"); eq(sent.knowledge, 100, "facts written once each");
  let peak = 0;
  sent.images.sort((a, b) => a - b).forEach((t, i) => { let n = 0; while (sent.images[i + n] < t + 900) n++; peak = Math.max(peak, n); });
  // The slot is taken just before the request leaves, so allow a little timing slack.
  ok(peak <= 24, `at most about 20 per window, saw ${peak}`);
  ok(waiting > 20, `people were told they are in line (${waiting})`);
});

test("50 people: which searches count as the same", async () => {
  const k = (q: string, p: string | null = null) => generationKey(q, p, "infographic");
  eq(await k("Jet  Engine!"), await k("jet engine"), "case and punctuation");
  ok(await k("jet engine") !== await k("jet engines"), "different words"); ok(await k("心臓") !== await k("時計"), "non-Latin");
  ok(await k("rotor", "a") !== await k("rotor", "b"), "context"); eq((await k("x", "y".repeat(9000))).length, 73, "short key");
});

test("50 people searching the same thing each get their own topic; a double tap gets one", async () => {
  const people = await Promise.all(Array.from({ length: 50 }, user));
  await Promise.all(people.flatMap((u) => [search(u, "Trending", "same"), search(u, "trending!", "same")]));
  await runJobs(supabaseAdmin()); await settle();
  eq(await q(`select count(distinct g.topic_id)::int t, count(*)::int n, bool_and(g.status='complete' and t.created_by = g.created_by) ok
    from visualpedia_generations g join visualpedia_topics t on t.id = g.topic_id`), [{ t: 50, n: 100, ok: true }], "own topics");
  eq([sent.knowledge, sent.images.length], [50, 50], "paid once per person");
  await search(people[0], "trending", "same"); await runJobs(supabaseAdmin()); await settle();
  eq(sent.knowledge, 51, "asking again later makes a new one");
});

test("a busy provider and dropped connections are retried without paying for the facts again", async () => {
  let n = 0;
  imageReply = () => { n++; if (n === 1) return new Response("{}", { status: 429 }); if (n === 2) throw new TypeError("connection reset"); return goodImage(); };
  const g = await search(await user(), "x");
  const run = runJobs(supabaseAdmin());
  const hurry = setInterval(() => db.exec("update visualpedia_jobs set run_after = now() where status='queued'"), 100);
  await run; await settle(); clearInterval(hurry);
  eq(await one("select status::text from visualpedia_generations where id=$1", [g]), "complete", "status");
  eq(sent.knowledge, 1, "facts");
});

test("a refusal fails once with its message; endless trouble gives up", async () => {
  imageReply = () => new Response("bad", { status: 400 });
  const g = await search(await user(), "x"); await runJobs(supabaseAdmin()); await settle();
  const [r] = await q("select status::text, error from visualpedia_generations where id=$1", [g]);
  eq(r.status, "failed", "status"); ok(r.error, "message"); eq(sent.images.length, 1, "no pointless retries");
  imageReply = () => new Response("busy", { status: 503 }); sent.images = [];
  const g2 = await search(await user(), "y");
  const hurry = setInterval(() => db.exec("update visualpedia_jobs set run_after = now() where status='queued'"), 50);
  await runJobs(supabaseAdmin()); await settle(); clearInterval(hurry);
  eq(await one("select status::text from visualpedia_generations where id=$1", [g2]), "failed", "gave up"); eq(sent.images.length, 6, "tries");
});

test("a stopped worker's job is picked up at the same step, and the old worker is locked out", async () => {
  const admin = supabaseAdmin(), g = await search(await user(), "x");
  const { data: a } = await admin.rpc("visualpedia_claim_job", { p_lease_seconds: 100 });
  // It saved the facts and half a topic, then died.
  const k = JSON.parse((await goodKnowledge().json()).output[0].arguments);
  await admin.rpc("visualpedia_advance_job", { p_job: a.job.id, p_token: a.job.lock_token, p_step: "knowledge", p_topic: null, p_payload: { ...a.job.payload, knowledge: k }, p_keep: true, p_lease_seconds: 100 });
  await db.query("insert into visualpedia_topics (id, slug, title) values ($1, 'mechanical-watch', 'half')", [a.job.id]);
  eq((await admin.rpc("visualpedia_claim_job", { p_lease_seconds: 100 })).data.job, undefined, "still locked");
  await db.exec("update visualpedia_jobs set locked_until = now() - interval '1 second'");
  await runJobs(admin); await settle();
  eq(await one("select status::text from visualpedia_generations where id=$1", [g]), "complete", "status");
  eq(sent.knowledge, 0, "facts reused"); eq(await q("select title, slug from visualpedia_topics"), [{ title: "Mechanical Watch", slug: "mechanical-watch" }], "no duplicate");
  eq((await admin.rpc("visualpedia_finish_job", { p_job: a.job.id, p_token: a.job.lock_token, p_extras: [] })).data, false, "old lock");
  await search(await user(), "z");
  await db.exec("update visualpedia_jobs set status='running', attempts=6, lock_token=gen_random_uuid(), locked_until=now()-interval '1 second' where status='queued'");
  await admin.rpc("visualpedia_claim_job", { p_lease_seconds: 100 });
  eq(await one("select status::text from visualpedia_generations order by created_at desc limit 1"), "failed", "dies every time");
});

test("daily budget stops new AI work, not reports or topics already started; waiting work wakes a worker", async () => {
  const u = await user(), admin = supabaseAdmin();
  await enforce(u, "chat", { perHour: 60 });
  await db.query("update visualpedia_app_config set daily_budget_usd = 1");
  await db.query("insert into visualpedia_api_usage (user_id, scope, model, kind, cost_usd) values ($1,'image','m','image',1.01)", [u]);
  let status = 0; try { await enforce(u, "chat", { perHour: 60 }); } catch (e) { status = (e as any).status; }
  eq(status, 429, "chat blocked"); await enforce(u, "report", { perHour: 20, spends: false });
  await search(u, "started"); await runJobs(admin);
  eq(await q("select kind, status from visualpedia_jobs"), [{ kind: "generate", status: "done" }], "finished");
  await db.exec("select visualpedia_wake_workers()"); eq(await one("select count(*)::int from net.calls"), 0, "no pointless wake-ups");
  await search(u, "waiting"); await db.exec("select visualpedia_wake_workers()");
  eq(await q("select url from net.calls"), [{ url: "http://supabase.test/functions/v1/run-jobs" }], "woken");
  await settle();
});

test("a topic without its picture gets one, once; one that has it costs nothing", async () => {
  const u = await user(), admin = supabaseAdmin();
  const id = await one("insert into visualpedia_topics (slug, title, created_by) values ('old','Old',$1) returning id", [u]) as string;
  // Two phones opening it together pay for it once.
  const [a, b] = await Promise.all([ensureTopicImage(admin, id, u), ensureTopicImage(admin, id, u)]);
  ok(a.imageUrl.endsWith(".webp") && a.imageUrl === b.imageUrl, "same picture"); await settle();
  eq([(await ensureTopicImage(admin, id, u)).imageUrl, sent.images.length], [a.imageUrl, 1], "saved");
});

test("a refused picture says so at once, and can be asked for again", async () => {
  const u = await user();
  const id = await one("insert into visualpedia_topics (slug, title, created_by) values ('old','Old',$1) returning id", [u]) as string;
  imageReply = () => new Response("bad", { status: 400 });
  const started = performance.now(); let message = "";
  try { await ensureTopicImage(supabaseAdmin(), id, u); } catch (e) { message = (e as Error).message; }
  eq([message, performance.now() - started < 10_000], ["Couldn't draw this picture. Try again.", true], "refused");
  imageReply = goodImage;
  ok((await ensureTopicImage(supabaseAdmin(), id, u)).imageUrl.endsWith(".webp"), "second try");
});

const plus = (u: string, until = "1 day") => db.query(
  "insert into visualpedia_plus_members (user_id, plan, expires_at) values ($1, 'monthly', now() + $2::interval) on conflict (user_id) do update set expires_at = excluded.expires_at", [u, until]);
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return [(e as { status: number }).status, (e as { code?: string }).code]; } return "allowed"; };

test("extra views are for Loupe Plus: each is drawn once, as asked, and stays when the plan ends", async () => {
  const u = await user(), admin = supabaseAdmin();
  const id = await one("insert into visualpedia_topics (slug, title, created_by, image_url) values ('w','W',$1,'main.webp') returning id", [u]) as string;
  eq(await refusal(ensureTopicImage(admin, id, u, "exploded")), [402, "plus_required"], "no plan");
  await plus(u, "-1 minute");
  eq(await refusal(ensureTopicImage(admin, id, u, "exploded")), [402, "plus_required"], "ended plan");
  eq([sent.images.length, await one("select count(*)::int from visualpedia_jobs")], [0, 0], "nothing paid for");

  await plus(u); prompts = [];
  const [a, b, c] = await Promise.all([ensureTopicImage(admin, id, u, "exploded"), ensureTopicImage(admin, id, u, "exploded"), ensureTopicImage(admin, id, u, "oblique")]);
  await settle();
  ok(a.imageUrl === b.imageUrl && a.imageUrl !== c.imageUrl, "a double tap gets one, two views get two");
  eq(sent.images.length, 2, "paid for");
  eq([prompts.filter((p) => p.includes("EXPLODED isometric")).length, prompts.filter((p) => p.includes("OBLIQUE projection")).length], [1, 1], "asked for the right views");
  const [t] = await q("select image_url, view_images, style_images from visualpedia_topics where id = $1", [id]) as any[];
  eq([t.image_url, t.style_images, Object.keys(t.view_images).sort()], ["main.webp", {}, ["exploded", "oblique"]], "saved beside the main picture");
  eq(sent.hotspots, 0, "parts are located on the main picture only");

  await plus(u, "-1 minute");
  eq(await ensureTopicImage(admin, id, u, "exploded"), a, "still theirs");
  eq(await refusal(ensureTopicImage(admin, id, u, "cutaway")), [402, "plus_required"], "no new ones");
});

test("a refused view can be asked for again at once", async () => {
  const u = await user(); await plus(u);
  const id = await one("insert into visualpedia_topics (slug, title, created_by, image_url) values ('w','W',$1,'main.webp') returning id", [u]) as string;
  imageReply = () => new Response("bad", { status: 400 });
  eq((await refusal(ensureTopicImage(supabaseAdmin(), id, u, "cutaway")) as unknown[])[0], 502, "refused");
  imageReply = goodImage;
  ok((await ensureTopicImage(supabaseAdmin(), id, u, "cutaway")).imageUrl.endsWith(".webp"), "second try");
});

test("extra views and new topics share the month's pictures", async () => {
  const u = await user(), admin = supabaseAdmin(); await plus(u);
  const topic = async (slug: string) => await one("insert into visualpedia_topics (slug, title, created_by, image_url) values ($1,'W',$2,'main.webp') returning id", [slug, u]) as string;
  const id = await topic("a"), id2 = await topic("b");
  const drew = (n: number, at: string) => db.query(`insert into visualpedia_api_usage (user_id, scope, model, kind, created_at) select $1,'image','m','image', ${at} from generate_series(1,$2::int)`, [u, n]);
  const left = async () => { const { data } = await admin.rpc("visualpedia_picture_allowance", { p_user: u }).single<any>(); return data.allowance - data.used; };
  await db.query("update visualpedia_plus_members set started_at = now() - interval '40 days' where user_id = $1", [u]);
  await drew(60, "date_trunc('month', now() at time zone 'utc') at time zone 'utc' - interval '1 second'");
  await db.query("insert into visualpedia_api_usage (user_id, scope, model, kind) values ($1,'text','m','text')", [u]);
  eq(await left(), 25, "last month and text don't count");

  await search(u, "watch"); await runJobs(admin); await settle();
  eq(await left(), 24, "a new topic uses one");
  await drew(22, "now()"); // two left
  imageReply = () => new Response("bad", { status: 400 });
  eq((await refusal(ensureTopicImage(admin, id, u, "cutaway")) as unknown[])[0], 502, "refused drawing");
  imageReply = goodImage;
  eq(await left(), 2, "a refused drawing is free");
  await ensureTopicImage(admin, id, u, "cutaway"); await settle();
  eq(await left(), 1, "a view uses one");

  const before = sent.images.length;
  const all = await Promise.all([ensureTopicImage(admin, id, u, "oblique"), ensureTopicImage(admin, id2, u, "oblique"), ensureTopicImage(admin, id2, u, "exploded")]
    .map((p) => p.then(() => "drawn", (e) => e.code)));
  await settle();
  eq([all.filter((r) => r === "drawn").length, all.filter((r) => r === "pictures_used_up").length], [1, 2], "asked together for the last one");
  eq([sent.images.length - before, await left()], [1, 0], "paid for");
  ok((await ensureTopicImage(admin, id, u, "cutaway")).imageUrl, "drawn views still open");

  await db.query("update visualpedia_plus_members set started_at = clock_timestamp() where user_id = $1", [u]);
  eq(await left(), 25, "pictures from before the plan don't count");
});

test("nobody can count someone else's pictures", async () => {
  const u = await user(), other = await user();
  await db.query("insert into visualpedia_api_usage (user_id, scope, model, kind) values ($1,'image','m','image'), ($2,'image','m','image')", [u, other]);
  const count = (who: string) => db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [u]); await tx.exec("set local role authenticated");
    return (await tx.query<{ used: number }>("select used from visualpedia_picture_allowance($1)", [who])).rows[0].used;
  });
  eq([await count(u), await count(other)], [1, 0], "own and other");
});

test("nobody can give themselves a plan, or see someone else's", async () => {
  const u = await user(), other = await user(); await plus(other);
  const as = async (sql: string) => { try { return await db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [u]); await tx.exec("set local role authenticated");
    return (await tx.query(sql)).rows.length;
  }); } catch { return "denied"; } };
  eq(await as("select * from visualpedia_plus_members"), 0, "read"); await plus(u);
  eq([await as("select * from visualpedia_plus_members"), await as("update visualpedia_plus_members set expires_at = 'infinity'"),
    await as(`insert into visualpedia_plus_members values ('${u}', 'yearly', 'infinity')`), await as("delete from visualpedia_plus_members"),
    await as(`select visualpedia_add_topic_view('${u}', 'x', 'y', 'z')`)], [1, "denied", "denied", "denied", "denied"], "own row is read-only");
});

test("an account deleted while its topic is being made leaves nothing behind", async () => {
  const u = await user(); await search(u, "x");
  knowledgeReply = async () => { await db.query("delete from auth.users where id = $1", [u]); return goodKnowledge(); };
  await runJobs(supabaseAdmin()); await settle();
  eq([await one("select count(*)::int from visualpedia_topics"), await one("select count(*)::int from visualpedia_jobs"), sent.images.length], [0, 0, 0], "left over");
});

test("the queue is closed to app users", async () => {
  for (const role of ["anon", "authenticated"]) {
    for (const sql of ["select * from visualpedia_jobs", "select runner_secret from visualpedia_app_config", "select visualpedia_take_image_slot()", "select visualpedia_claim_job(1)", "select visualpedia_wake_workers()"]) {
      let denied = false;
      try { await db.transaction(async (tx) => { await tx.exec(`set local role ${role}`); await tx.query(sql); }); } catch (e) { denied = String(e).includes("permission denied"); }
      ok(denied, `${role} can run: ${sql}`);
    }
  }
});
Object.assign(console, quiet);
if (!Deno.env.get("VERBOSE")) console.error = console.warn = () => {};
