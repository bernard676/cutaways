// deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/reports.test.ts
import { rest, startDatabase } from "./fake_supabase.ts";

Deno.env.set("SUPABASE_URL", "http://abc.supabase.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service");
Deno.env.set("OPENAI_API_KEY", "test");
const mailSettings = { RESEND_API_KEY: "test", REPORT_EMAIL_FROM: "Loupe <a@loupe.test>", REPORT_EMAIL_TO: "b@loupe.test" };
for (const [k, v] of Object.entries(mailSettings)) Deno.env.set(k, v);

let background: Promise<unknown>[] = [];
// deno-lint-ignore no-explicit-any
(globalThis as any).EdgeRuntime = { waitUntil: (p: Promise<unknown>) => background.push(p) };
console.error = () => {};

const db = await startDatabase();
const api = rest(db);
interface Mail { subject: string; text: string; html: string; key: string }
let mails: Mail[] = [], mailReplies: Response[] = [], paid = 0;
globalThis.fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname.startsWith("/rest/v1/")) return await api(url, init);
  if (url.pathname === "/auth/v1/user") {
    return Response.json({ id: new Headers(init.headers).get("authorization")!.slice(7), aud: "authenticated" });
  }
  if (url.hostname === "api.resend.com") {
    mails.push({ ...JSON.parse(init.body as string), key: new Headers(init.headers).get("idempotency-key") });
    return mailReplies.shift() ?? Response.json({ id: "1" });
  }
  // Checking a message's wording is free and may come before the topic lookup.
  if (!url.pathname.endsWith("/moderations")) paid++;
  return new Response("{}", { status: 400 });
};

// The functions exactly as deployed: each one hands its handler to Deno.serve.
const handlers: Record<string, (r: Request) => Promise<Response>> = {};
const NAMES = ["report-content", "chat", "explain", "generate-repair-guide", "ensure-topic-image", "ensure-topic-layer", "generate-cross-section", "regenerate-topic-image"];
for (const name of NAMES) {
  // deno-lint-ignore no-explicit-any
  (Deno as any).serve = (h: (r: Request) => Promise<Response>) => { handlers[name] = h; };
  await import(`../functions/${name}/index.ts`);
}
const call = async (fn: string, user: string, body: unknown) => {
  const res = await handlers[fn](new Request("http://x", { method: "POST", headers: { Authorization: `Bearer ${user}` }, body: JSON.stringify(body) }));
  const out = { status: res.status, body: await res.json() };
  await Promise.all(background);
  background = [];
  return out;
};

const one = async (sql: string, args: unknown[] = []) => Object.values((await db.query<Record<string, unknown>>(sql, args)).rows[0] ?? {})[0];
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
};
const user = async () => (await one("insert into auth.users default values returning id")) as string;
let n = 0;
const topic = async (title = "Watch") => {
  const id = (await one("insert into visualpedia_topics (slug, title, description) values ($1, $2, 'd') returning id", [`t-${n++}`, title])) as string;
  await db.query("insert into visualpedia_components (topic_id, name) values ($1, 'Gear')", [id]);
  await db.query("insert into visualpedia_topic_explanations (topic_id, level, content) values ($1, 'expert', 'saved')", [id]);
  mails = [];
  return id;
};
// What the app can read, as a signed-in person.
const readable = (id: string) => db.transaction(async (tx) => {
  await tx.exec("set local role authenticated");
  const count = async (t: string, c: string) => Number((await tx.query<{ n: number }>(`select count(*) n from ${t} where ${c} = $1`, [id])).rows[0].n);
  return [await count("visualpedia_topics", "id"), await count("visualpedia_components", "topic_id"), await count("visualpedia_topic_explanations", "topic_id")];
});
const report = async (id: string, by?: string, reason = "spam") => await call("report-content", by ?? await user(), { topicId: id, reason });

Deno.test("each new report sends one email; repeats by the same person send none", async () => {
  const id = await topic("<b>Watch</b>\nBcc: x"), me = await user();
  eq(await report(id, me), { status: 200, body: { ok: true } }, "first");
  eq(await report(id, me), { status: 200, body: { ok: true } }, "repeat");
  eq(mails.length, 1, "emails");
  eq(mails[0].subject, "New report: <b>Watch</b> Bcc: x", "subject stays on one line");
  eq(mails[0].html.includes("<b>Watch"), false, "title is escaped");
  eq(mails[0].html.includes(me) || mails[0].text.includes(me), false, "reporter is not named");
  eq(mails[0].text.includes("https://supabase.com/dashboard/project/abc/sql/new?content="), true, "link");
  eq(await readable(id), [1, 1, 1], "still visible");
});

Deno.test("the third person hides the topic everywhere", async () => {
  const id = await topic(), me = await user();
  await report(id, me); await report(id, me); await report(id);
  eq(await readable(id), [1, 1, 1], "two people are not enough");
  await report(id);
  eq(await readable(id), [0, 0, 0], "hidden");
  eq(mails.map((m) => m.subject), ["New report: Watch", "New report: Watch", "Reported and hidden: Watch"], "emails");
  for (const [fn, extra] of Object.entries({
    chat: { message: "hi" }, explain: { level: "expert" }, "generate-repair-guide": { part: "gear" }, "ensure-topic-image": {},
    "ensure-topic-layer": { layer: "structure" }, "generate-cross-section": { orientation: "horizontal", position: 0.5 }, "regenerate-topic-image": {},
  })) {
    eq(await call(fn, me, { topicId: id, ...extra }), { status: 404, body: { error: "This topic isn't available." } }, fn);
  }
  eq(paid, 0, "no paid calls for a hidden topic");
});

Deno.test("reports arriving together still hide it, once", async () => {
  const id = await topic(), people = await Promise.all([user(), user(), user(), user()]);
  await Promise.all(people.map((p) => report(id, p)));
  eq(await readable(id), [0, 0, 0], "hidden");
  eq(mails.length, 4, "emails");
});

Deno.test("restoring shows it and starts the count again; hiding keeps it down", async () => {
  const id = await topic();
  await report(id); await report(id); await report(id);
  await db.query("select visualpedia_restore_topic($1)", [id]);
  eq(await readable(id), [1, 1, 1], "restored");
  await report(id); await report(id);
  eq(await readable(id), [1, 1, 1], "old reports don't count");
  await db.query("select visualpedia_hide_topic($1)", [id]);
  eq(await readable(id), [0, 0, 0], "hidden by hand");
  eq(await one("select count(*)::int from visualpedia_content_reports where topic_id = $1 and status = 'open'", [id]), 0, "none left open");
});

Deno.test("an available topic still works in the other functions", async () => {
  eq(await call("explain", await user(), { topicId: await topic(), level: "expert" }), { status: 200, body: { content: "saved", cached: true, paidBy: "none" } }, "explain");
});

Deno.test("mail trouble never loses the report", async () => {
  const id = await topic();
  mailReplies = [new Response("busy", { status: 503 })];
  await report(id);
  eq([mails.length, mails[0].key === mails[1].key], [2, true], "one retry with the same key");
  mails = []; mailReplies = [new Response("bad key", { status: 401 })];
  eq((await report(await topic())).status, 200, "refused email");
  eq(mails.length, 1, "no pointless retry");
  Deno.env.delete("RESEND_API_KEY");
  const quiet = await topic();
  eq((await report(quiet)).status, 200, "no key");
  Deno.env.set("RESEND_API_KEY", "test");
  eq([mails.length, await one("select count(*)::int from visualpedia_content_reports where topic_id = $1", [quiet])], [0, 1], "saved without email");
});

Deno.test("bad input and closed doors", async () => {
  eq((await report(crypto.randomUUID())).status, 404, "unknown topic");
  eq((await report(await topic(), undefined, "nonsense")).status, 400, "unknown reason");
  const id = await topic(), me = await user();
  for (const sql of [`select visualpedia_file_report('${id}', '${me}', 'spam', null)`, `select visualpedia_hide_topic('${id}')`, `select visualpedia_restore_topic('${id}')`,
    `insert into visualpedia_content_reports (topic_id, reporter_id, reason) values ('${id}', '${me}', 'spam')`]) {
    let refused = false;
    try { await db.transaction(async (tx) => { await tx.exec("set local role authenticated"); await tx.query(sql); }); } catch (e) { refused = /permission denied|row-level security/.test(String(e)); }
    eq(refused, true, sql);
  }
});
