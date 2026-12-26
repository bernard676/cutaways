// deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/own_key.test.ts
// A person's own OpenAI key: used for their request only, never stored or logged.
import { rest, startDatabase } from "./fake_supabase.ts";

Deno.env.set("SUPABASE_URL", "http://abc.supabase.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service");
Deno.env.set("OPENAI_API_KEY", "loupe-key");
const KEY = "sk-made-up-person-key";

const logged: string[] = [];
for (const level of ["log", "warn", "error"] as const) console[level] = (...a: unknown[]) => { logged.push(JSON.stringify(a)); };

const db = await startDatabase();
const api = rest(db);
let used: string[] = [];
let refusal: Response | null = null;
globalThis.fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const auth = new Headers(init.headers).get("authorization") ?? "";
  if (url.pathname.startsWith("/rest/v1/")) return await api(url, init);
  if (url.pathname === "/auth/v1/user") return Response.json({ id: auth.slice(7), aud: "authenticated" });
  if (url.pathname === "/v1/moderations") return Response.json({ results: [{ flagged: false }] });
  used.push(auth.slice(7));
  if (refusal && auth.endsWith(KEY)) return refusal.clone();
  const usage = { input_tokens: 1000, output_tokens: 1000 };
  return Response.json(JSON.parse(init.body as string).tools
    ? { usage, output: [{ type: "function_call", arguments: '{"relevant":true,"title":"Fix","introduction":"i","toolsNeeded":[],"steps":[]}' }] }
    : { usage, output: [{ type: "message", content: [{ type: "output_text", text: '{"label":"gear","detail":null,"alternatives":[]}' }] }] });
};

const handlers: Record<string, (r: Request) => Promise<Response>> = {};
for (const name of ["chat", "explain", "identify", "generate-repair-guide"]) {
  // deno-lint-ignore no-explicit-any
  (Deno as any).serve = (h: (r: Request) => Promise<Response>) => { handlers[name] = h; };
  await import(`../functions/${name}/index.ts`);
}
const call = async (fn: string, user: string, body: unknown) => {
  used = [];
  const res = await handlers[fn](new Request("http://x", { method: "POST", headers: { Authorization: `Bearer ${user}` }, body: JSON.stringify(body) }));
  return { status: res.status, body: await res.json() };
};
const one = async (sql: string, args: unknown[] = []) => Object.values((await db.query<Record<string, unknown>>(sql, args)).rows[0] ?? {})[0];
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, expected ${JSON.stringify(b)}`);
};
const user = async () => (await one("insert into auth.users default values returning id")) as string;
let n = 0;
const topic = async (owner: string) => (await one("insert into visualpedia_topics (slug, title, description, created_by) values ($1, 'Watch', 'd', $2) returning id", [`t-${n++}`, owner])) as string;
const requests = (topicId: string) => ({
  chat: { topicId, message: "hi" },
  explain: { topicId, level: "expert" },
  identify: { imageBase64: "aaaa", contentType: "image/png" },
  "generate-repair-guide": { topicId, part: "gear" },
});
const spent = async (u: string) => Number(await one("select count(*) from visualpedia_api_usage where user_id = $1", [u]));

Deno.test("each function uses the person's key, says so, and doesn't charge Loupe", async () => {
  const me = await user();
  for (const [fn, body] of Object.entries(requests(await topic(me)))) {
    const res = await call(fn, me, { ...body, openaiKey: KEY });
    eq([res.status, res.body.paidBy, used], [200, "own", [KEY]], fn);
  }
  eq(await spent(me), 0, "usage rows");
});

Deno.test("without a key, Loupe pays as before", async () => {
  const me = await user();
  for (const [fn, body] of Object.entries(requests(await topic(me)))) {
    const res = await call(fn, me, body);
    eq([res.status, res.body.paidBy, used], [200, "loupe", ["loupe-key"]], fn);
  }
  eq(await spent(me), 4, "usage rows");
});

Deno.test("a saved explanation costs nobody anything", async () => {
  const me = await user(), id = await topic(me);
  await call("explain", me, { topicId: id, level: "expert" });
  eq([(await call("explain", me, { topicId: id, level: "expert", openaiKey: KEY })).body.paidBy, used], ["none", []], "cached");
});

for (const [name, reply, code] of [
  ["out of credit", () => Response.json({ error: { type: "insufficient_quota" } }, { status: 429 }), "own_key_out_of_credit"],
  ["over its spending limit", () => Response.json({ error: { code: "billing_hard_limit_reached" } }, { status: 400 }), "own_key_out_of_credit"],
  ["revoked", () => Response.json({ error: { message: `Incorrect API key provided: ${KEY}` } }, { status: 401 }), "own_key_rejected"],
] as const) {
  Deno.test(`a key that is ${name}: the app is told, and Loupe's key isn't used instead`, async () => {
    const me = await user(), id = await topic(me);
    refusal = reply();
    for (const [fn, body] of Object.entries(requests(id))) {
      const res = await call(fn, me, { ...body, openaiKey: KEY });
      eq([res.status, res.body.code, used], [402, code, [KEY]], fn);
    }
    refusal = null;
    eq(Number(await one("select count(*) from visualpedia_chat_messages where topic_id = $1", [id])), 0, "no half-finished chat");
  });
}

Deno.test("OpenAI being busy is not a key problem", async () => {
  refusal = Response.json({ error: { type: "rate_limit_exceeded" } }, { status: 429 });
  const me = await user();
  const res = await call("generate-repair-guide", me, { ...requests(await topic(me))["generate-repair-guide"], openaiKey: KEY });
  refusal = null;
  eq([res.status, res.body.code], [429, undefined], "busy");
});

Deno.test("Loupe being out of credit doesn't look like the person's problem", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (i, init) => String(i).includes("/v1/responses")
    ? Promise.resolve(Response.json({ error: { type: "insufficient_quota" } }, { status: 429 })) : real(i, init);
  const me = await user();
  const res = await call("generate-repair-guide", me, requests(await topic(me))["generate-repair-guide"]);
  globalThis.fetch = real;
  eq(res.body.code, undefined, "code");
});

Deno.test("the daily budget stops Loupe's requests, not the person's own", async () => {
  const me = await user(), id = await topic(me);
  await db.exec("update visualpedia_app_config set daily_budget_usd = 0");
  eq((await call("chat", me, requests(id).chat)).status, 429, "Loupe's");
  eq((await call("chat", me, { ...requests(id).chat, openaiKey: KEY })).status, 200, "own");
  await db.exec("update visualpedia_app_config set daily_budget_usd = 25");
});

Deno.test("only an OpenAI key is accepted, and no key reaches the logs or the database", async () => {
  const me = await user(), id = await topic(me);
  for (const bad of ["sk-ant-made-up", "nonsense", "sk-a b", 5]) {
    eq([(await call("chat", me, { ...requests(id).chat, openaiKey: bad })).body.code, used], ["own_key_rejected", []], String(bad));
  }
  eq(logged.some((l) => l.includes(KEY)), false, "logs");
  const tables = (await db.query<{ t: string }>("select tablename t from pg_tables where schemaname = 'public'")).rows;
  for (const { t } of tables) eq(Number(await one(`select count(*) from public.${t} x where x::text like '%${KEY}%'`)), 0, t);
});
