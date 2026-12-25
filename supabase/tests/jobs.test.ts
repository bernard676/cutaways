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

test("a topic is made, with its parts located and all four pictures", async () => {
  const g = await search(await user(), "watch");
  await runJobs(supabaseAdmin()); await settle();
  const [row] = await q("select status, topic_id, error from visualpedia_generations where id = $1", [g]);
  eq(row.status, "complete", "status"); eq(row.error, null, "error");
  const [t] = await q("select * from visualpedia_topics where id = $1", [row.topic_id]) as any[];
  ok(t.image_url.endsWith(".webp"), "main picture"); eq(Object.keys(t.style_images).sort(), ["infographic", "sketch"], "styles");
  eq(Object.keys(t.cross_section_images.infographic).sort(), ["horizontal", "vertical"], "sections");
  eq(t.style_images.infographic.url, t.image_url, "primary url");
  eq(await one("select count(*)::int from visualpedia_components where metadata ? 'bbox'"), 1, "hotspots");
  eq(await one("select count(*)::int from visualpedia_relationships"), 1, "relationships");
  eq([sent.knowledge, sent.images.length, sent.hotspots], [1, 4, 1], "calls");
});

test("100 people at once: everyone gets a topic and the image limit holds", async () => {
  await reset(20, "1 second");
  const people = await Promise.all(Array.from({ length: 100 }, user));
  await Promise.all(people.map((u, i) => search(u, `topic ${i}`)));
  for (let i = 0; i < 30; i++) EdgeRuntime.waitUntil(runJobs(supabaseAdmin()));
  let firstExtra = 0, waiting = 0;
  for (let i = 0; i < 8; i++) {
    await pause(500);
    waiting = Math.max(waiting, await one("select count(*)::int from visualpedia_generations where queued_since is not null") as number);
    firstExtra ||= await one("select count(*)::int from visualpedia_jobs where kind='picture' and status='done'") as number;
  }
  await settle();
  eq(await q("select status::text, count(*)::int n from visualpedia_generations group by 1"), [{ status: "complete", n: 100 }], "results");
  eq(sent.images.length, 400, "pictures"); eq(sent.knowledge, 100, "facts written once each");
  let peak = 0;
  sent.images.sort((a, b) => a - b).forEach((t, i) => { let n = 0; while (sent.images[i + n] < t + 900) n++; peak = Math.max(peak, n); });
  // The slot is taken just before the request leaves, so allow a little timing slack.
  ok(peak <= 24, `at most about 20 per window, saw ${peak}`);
  ok(waiting > 20, `people were told they are in line (${waiting})`);
  const last = await one("select max(updated_at) from visualpedia_jobs where kind='generate'") as Date;
  const extrasBefore = await one("select count(*)::int from visualpedia_jobs where kind='picture' and updated_at < $1::timestamptz - interval '1 second'", [last]) as number;
  ok(extrasBefore < 30, `main pictures go first (${extrasBefore} extras earlier)`);
});

test("50 people: which searches count as the same", async () => {
  const k = (q: string, p: string | null = null) => generationKey(q, p, "infographic");
  eq(await k("Jet  Engine!"), await k("jet engine"), "case and punctuation");
  ok(await k("jet engine") !== await k("jet engines"), "different words"); ok(await k("心臓") !== await k("時計"), "non-Latin");
  ok(await k("rotor", "a") !== await k("rotor", "b"), "context"); eq((await k("x", "y".repeat(9000))).length, 73, "short key");
});

test("50 people searching the same thing share one topic", async () => {
  const people = await Promise.all(Array.from({ length: 50 }, user));
  const half = people.slice(0, 25).map((u) => search(u, "Trending", "same"));
  await Promise.all(half); const run = runJobs(supabaseAdmin()); await pause(40);
  await Promise.all(people.slice(25).map((u) => search(u, "trending!", "same")));
  await run; await settle();
  eq(await q("select count(distinct topic_id)::int t, count(*)::int n, bool_and(status='complete') ok from visualpedia_generations"), [{ t: 1, n: 50, ok: true }], "shared");
  eq([sent.knowledge, sent.images.length], [1, 4], "paid once");
  await search(await user(), "trending", "same"); await runJobs(supabaseAdmin()); await settle();
  eq(sent.knowledge, 2, "asking again later makes a new one");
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

test("daily budget stops new AI work and extras, not reports or topics already started", async () => {
  const u = await user(), admin = supabaseAdmin();
  await enforce(u, "chat", { perHour: 60 });
  await db.query("update visualpedia_app_config set daily_budget_usd = 1");
  await db.query("insert into visualpedia_api_usage (user_id, scope, model, kind, cost_usd) values ($1,'image','m','image',1.01)", [u]);
  let status = 0; try { await enforce(u, "chat", { perHour: 60 }); } catch (e) { status = (e as any).status; }
  eq(status, 429, "chat blocked"); await enforce(u, "report", { perHour: 20, spends: false });
  await search(u, "started"); await runJobs(admin);
  eq(await q("select kind, status, count(*)::int n from visualpedia_jobs group by 1,2 order by 1"), [{ kind: "generate", status: "done", n: 1 }, { kind: "picture", status: "queued", n: 3 }], "extras wait");
  await db.exec("select visualpedia_wake_workers()"); eq(await one("select count(*)::int from net.calls"), 0, "no pointless wake-ups");
  await db.exec("update visualpedia_api_usage set created_at = now() - interval '1 day'; select visualpedia_wake_workers()");
  eq(await q("select url, count(*)::int n from net.calls group by 1"), [{ url: "http://supabase.test/functions/v1/run-jobs", n: 3 }], "resumes next day");
  await settle();
});

test("opening an old topic queues what is missing and waits only for the main picture", async () => {
  const id = await one("insert into visualpedia_topics (slug, title) values ('old','Old') returning id") as string;
  const r = await ensureTopicImage(supabaseAdmin(), id, await user());
  ok(r.imageUrl.endsWith(".webp") && !r.alreadyHadImage, "main"); await settle();
  const again = await ensureTopicImage(supabaseAdmin(), id, null); eq([again.alreadyHadImage, again.pending], [true, 0], "nothing left");
  eq(sent.images.length, 4, "pictures");
});

test("a blocked person's topic is never shared; the queue is closed to app users", async () => {
  const [a, b] = [await user(), await user()];
  await db.query("insert into visualpedia_user_blocks values ($1,$2)", [b, a]);
  await search(a, "x", "k"); await search(b, "x", "k"); await search(b, "x", "k");
  eq(await one("select count(distinct job_id)::int from visualpedia_generations"), 2, "separate jobs");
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
