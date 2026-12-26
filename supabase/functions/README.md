# Visualpedia Edge Functions

Server-side pipeline for the Loupe / Visualpedia apps. Added 2026-09-10 in the Loupe
`security-hardening` pass: the AI generation, chat, and image-identification pipeline used to
run in the client (with the Anthropic + Gemini keys embedded in the app binary). It now runs
here, behind the user's JWT, with the provider key held as a function secret. As of 2026-09-15
the whole pipeline (text, vision, and image) runs on OpenAI only — Anthropic and Gemini have
been removed, not just as a fallback.

- **Runtime:** Deno (Supabase Edge Functions).
- **DB access:** service role (`_shared/supabaseAdmin.ts`) — bypasses RLS. All knowledge-graph
  writes go through this; the client has no INSERT/UPDATE policies on those tables.
- **Auth:** every function except `run-jobs` is deployed with `verify_jwt = true`. `_shared/auth.ts:requireUser`
  additionally resolves the concrete user id.
- **Project ref:** `llcdfbugfgvpbnebejlh` · base URL
  `https://llcdfbugfgvpbnebejlh.supabase.co/functions/v1/<name>`
- **Swift client:** `Loupe/Backend/EdgeFunctions.swift` (one method per function).

The prompts, JSON schema, slug logic, hotspot clamping, and error classification in `_shared/`
are ports of the Loupe Swift sources — each file's header cites the original. Keep them in sync
if the Swift side ever changes (it shouldn't; this is now the source of truth).

---

## Functions

All are `POST`, JSON in / JSON out. On failure: `{ "error": string }` with a 4xx/5xx status.

### `generate`  — start a topic generation
```
POST { query: string (≤200 chars), parentContext?: string }
→ 202 { generationId: string }
```
Inserts a `visualpedia_generations` row attached to a job, returns immediately, then works on the
queue in `EdgeRuntime.waitUntil`. If the same person is already having the
same search made, the row joins that job.

1. `knowledge` — OpenAI forced tool call, schema `_shared/knowledge.ts:KNOWLEDGE_JSON_SCHEMA`; insert
   topic + components + relationships (service role, `created_by = user`)
2. `image` — OpenAI infographic (`_shared/infographicPrompt.ts`) → upload to
   `visualpedia-topic-images/{topicId}/{uuid}.webp` → set `image_url` / `image_storage_path`
3. `hotspots` — OpenAI vision → `visualpedia_components.metadata.bbox`; then `complete` (with
   `topic_id`), or `failed` (with `error`)

The client polls the `visualpedia_generations` row (RLS `select_own`) and maps `status` to its
progress UI. Rate limit: **10/hour, 40/day** per user.

### `ensure-topic-image` — backfill a missing infographic
```
POST { topicId: string, view?: "oblique"|"perspective"|"exploded"|"cutaway" }
→ 200 { imageUrl: string }
```
Returns the topic's isometric picture, or that extra view, drawing it first if it is missing. Drawing a view needs
Loupe Plus (`_shared/plus.ts`; 402 `plus_required` without it) and uses one of the
month's 25 pictures (402 `pictures_used_up`; `visualpedia_picture_allowance`); a drawn one stays available. To try views before
purchases exist, add your account to `visualpedia_plus_members`. Only for the topic's owner, like every
function that takes a topic id (`_shared/topics.ts:requireOwnTopic`; others get a 404). Rate limit: **10/hour, 40/day**.

### `run-jobs` — start a queue worker
```
POST (header x-runner-secret)
→ 202
```
Called by `pg_cron` and by workers handing over, never by the app. Deployed with `verify_jwt = false`;
it checks the secret in `visualpedia_app_config`, which allows this and nothing else.

### `chat` — tutor chat about a topic
```
POST { topicId: string, message: string (≤4000), componentId?: string }
→ 200 { reply: string }
```
Builds the system prompt (topic + optional component + last 12 messages), persists the user
row, calls OpenAI, persists the assistant row (or a canned apology row + a 502 on model
failure). The client only *reads* history (RLS `select_own`). Rate limit: **60/hour**.

### `identify` — name the subject in a photo
```
POST { imageBase64: string (≤~6.7 MB → ~5 MB decoded), contentType: "image/jpeg"|"image/png"|"image/webp"|"image/gif" }
→ 200 { label: string|null, detail: string|null, alternatives: string[] }
```
OpenAI vision. `label` is null when the photo isn't a nameable physical subject. Rate
limit: **30/hour**. (The client downscales to a 1024px JPEG before sending.)

### `delete-account` — permanent account deletion (App Store 5.1.1(v))
```
POST (no body)
→ 200 { ok: true }
```
`auth.admin.deleteUser(userId)`. FK cascades clean the user's private rows
(`visualpedia_generations` / `_bookmarks` / `_search_history` / `_chat_messages` /
`_rate_limits` / `_user_blocks`; `visualpedia_topics` with their parts, chats and reports / `visualpedia_jobs`). The topics' picture
files are listed first, so nothing is deleted if that fails, and removed after the login. The client signs out locally after a 200. No rate limit.

### `report-content` — UGC moderation report (App Store 1.2)
```
POST { topicId: string, reason: "inaccurate"|"offensive"|"spam"|"sexual"|"violent"|"other", detail?: string (≤2000) }
→ 200 { ok: true }
```
`visualpedia_file_report` saves the report (one open report per person and topic). People can only report
their own topics, because they see no others. A new report is then emailed (`_shared/reportEmail.ts`), without the
reporter's name; if the email fails, the report is still saved and the error logged. Rate limit: **20/hour,
60/day**.

> **Triage:** `select * from visualpedia_content_reports where status = 'open' order by created_at;`
> must be reviewed within 24h. Then run `select visualpedia_hide_topic('<topic id>');` to take the topic down
> or `select visualpedia_restore_topic('<topic id>');` if it is fine. Both close its reports.

---

## Notebooks, adaptive explanations & illustrations (added 2026-09-13/14)

Three iOS-only Loupe features (the RN client doesn't have these screens). Same posture as
above: service-role-only writes on every new table, private path-scoped storage buckets
(not the public `visualpedia-topic-images` pattern), per-user rate limits.

### `process-notebook-upload` — "upload → learning experience"
```
POST { notebookId: string, sourceType: "pdf"|"image"|"text", storagePath?: string,
       originalFilename?: string, textContent?: string }
→ 202 { itemId: string }
```
Verifies `notebookId` belongs to the caller, inserts a `visualpedia_notebook_items` row
(`status: queued`), returns immediately, then in `EdgeRuntime.waitUntil`:

1. `extracting` — for `pdf`/`image`, download the file from `visualpedia-notebook-uploads` and
   base64-encode it; `text` sources skip this (the client sent `textContent` directly).
2. `structuring` — one forced OpenAI tool call grounded in the attached source (PDF via a
   `document` content block — net-new, not used anywhere else in this codebase — or `image`, or
   plain text), schema in `_shared/learningMaterial.ts`. Unlike topic generation, this is
   explicitly *not* open-domain — the prompt instructs the model to stay grounded in what the
   source actually contains.
3. `complete` (with `learning_material`), or `failed` (with `error`).

Rate limit: **10/hour, 30/day**.

### `explain` — adaptive explanations
```
POST { topicId: string, level: "beginner"|"intermediate"|"expert", componentId?: string }
→ 200 { content: string, cached: bool }
```
Cache-first against `visualpedia_topic_explanations` (private like its topic; no client insert/update). On a miss: load the topic (+
component if given), build a level-conditioned system prompt (mirrors `chat`'s
`buildSystemPrompt` but single-turn, no history), one unforced OpenAI call, upsert the cache
row. A concurrent duplicate insert on the same `(topic_id, component_id, level)` is a benign
race (the unique index enforces one row; either request's content is equally valid to serve).
Rate limit: **30/hour, 120/day**.

### `generate-notebook-illustration` — "what can be illustrated here?"
```
POST { itemId: string, focus?: { kind: "section"|"keyConcept"|"flashcard", index: number } }
→ 202 { illustrationIds: string[] }
```
`focus` given ("manual") = exactly 1 illustration for that specific card; omitted ("auto") = up
to 3, scanning the whole note. Loads the item's `learning_material`, calls
`_shared/illustrationSpec.ts:generateIllustrationSpecs(...)` (forced OpenAI tool call producing
`label`/`imagePrompt`/`components`/`materials`/`construction` per idea — materials/construction
may be empty arrays when the subject has no physical parts or sequence), inserts one `queued`
`visualpedia_notebook_illustrations` row per idea, returns their ids immediately, then in
`EdgeRuntime.waitUntil` generates each image **sequentially** (not parallel — keeps the job
inside the wall-clock budget and avoids bursting OpenAI) by reusing `_shared/openaiImage.ts:
generateImage` / `_shared/infographicPrompt.ts:buildInfographicPrompt` **verbatim** — the exact
same cutaway template `generate` uses for topics, just fed an OpenAI-derived spec instead of a
topic-generation result. Uploads to `visualpedia-notebook-illustrations/{userId}/{itemId}/
{illustrationId}.webp`. Rate limit: **6/hour, 20/day** (image generation is the most expensive
op in the app — see `Loupe/docs/PRICING.md`).

---

## A person's own OpenAI key

`chat`, `explain`, `identify` and `generate-repair-guide` accept an optional `openaiKey` in the body and use
it instead of Loupe's for that request. It is never stored or logged (`_shared/ownKey.ts`), and its usage
isn't recorded, so it doesn't count toward the daily budget. The moderation check stays on Loupe's key.

- Success adds `paidBy`: `own`, `loupe`, or `none` for a saved explanation.
- A key problem returns **402** with `code` `own_key_out_of_credit` or `own_key_rejected`. Loupe's key is not
  used instead; the app decides that. `chat` saves nothing in that case.

Don't pass the key to `runJobs`: a worker also works on other people's topics.

## Shared modules (`_shared/`)

| File | Purpose | Ported from |
|---|---|---|
| `cors.ts` | permissive CORS + `jsonResponse` helper | — |
| `supabaseAdmin.ts` | service-role client factory + bucket constant | — |
| `auth.ts` | `requireUser(req)` → `{id, email}` or 401; `HttpError` | — |
| `rateLimit.ts` | `enforce(userId, bucket, {perHour, perDay})` via `visualpedia_rate_limit_hit()`, plus the app-wide daily budget | — |
| `errors.ts` | `ApiError`, `throwClean`, `GENERIC_ERROR_MESSAGE` | `Loupe AI/AIError.swift` |
| `openai.ts` | Responses API client (`messages`, `askForStructuredJSON`) + `visionAskJSON` + `extractJSON` | `AnthropicClient.swift` / `VisionClient.swift` |
| `openaiImage.ts` | `generateImage(knowledge)` — Images API | `GeminiClient.swift` |
| `knowledge.ts` | `SYSTEM_PROMPT`, `KNOWLEDGE_JSON_SCHEMA`, `generateKnowledge` | `KnowledgeGenerator.swift` |
| `infographicPrompt.ts` | `buildInfographicPrompt(knowledge)` | `InfographicPrompt.swift` |
| `hotspots.ts` | `detectHotspots`, `clampBox` | `HotspotDetector.swift` |
| `slug.ts` | `makeSlug`, `uniqueSlug` | `Slug.swift` + `GenerationPipeline.uniqueSlug` |
| `jobs.ts` | the queue worker: `runJobs`, `ensureTopicImage` | — |
| `imageSlots.ts` | `waitForImageSlot` for image requests outside the queue | — |
| `pipeline.ts` | building blocks of a topic: save knowledge, draw, locate parts | `Services/GenerationPipeline.swift` |
| `learningMaterial.ts` | `LEARNING_MATERIAL_JSON_SCHEMA`, `generateLearningMaterial` | `Models/Notebook.swift` |
| `notebookPipeline.ts` | `runNotebookPipeline` (extract → structure → complete/failed) | `Services/NotebookUploadPipeline.swift` |
| `illustrationSpec.ts` | `generateIllustrationSpecs` — "what can be illustrated here?" | — (net-new, no client-side equivalent) |
| `notebookIllustrationPipeline.ts` | `runNotebookIllustrationPipeline` (sequential image generation) | — |

`openai.ts` also exports `askForStructuredJSON` — a forced tool-call helper (OpenAI Responses
API `tools`/`tool_choice`) that additionally accepts a PDF `input_file` attachment; every schema
above (`knowledge.ts`, `learningMaterial.ts`, `illustrationSpec.ts`) goes through this one
function. `infographicPrompt.ts`'s `buildInfographicPrompt` / `openaiImage.ts`'s `generateImage`
are typed against a narrower `InfographicSubject` interface (just
`imagePrompt`/`materials`/`construction`/`components`) so `illustrationSpec.ts` can drive the
exact same template from an OpenAI-derived spec instead of a full topic-generation result.

Models: `OPENAI_TEXT_MODEL` (default `gpt-4.1`, text + vision), `OPENAI_IMAGE_MODEL` (default
`gpt-image-2.5-flare`, infographic). Both are `Deno.env` overrides in `_shared/openai.ts` /
`_shared/openaiImage.ts` — bump the default there when a newer model should become standard.

---

## Secrets

Set in **Dashboard → Edge Functions → Secrets** or the CLI:

```bash
supabase secrets set --project-ref llcdfbugfgvpbnebejlh \
  OPENAI_API_KEY=sk-...
```

Optional overrides (defaults live in `_shared/openai.ts` / `_shared/openaiImage.ts`):
`OPENAI_TEXT_MODEL`, `OPENAI_IMAGE_MODEL`.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically for deployed
functions (only needed explicitly for `supabase functions serve`, in `supabase/functions/.env`).

> ⚠️ `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` are no longer read by any function — remove them
> from the project's secrets once `OPENAI_API_KEY` is confirmed working, so a stale/compromised
> key isn't sitting around unused. The keys that shipped in the old client builds
> (`sk-ant-api03-d1FIL7…`, `AQ.Ab8RN6…`) were already flagged **compromised**; rotate/revoke them
> at the provider regardless. Until `OPENAI_API_KEY` is set, every AI function returns
> `500 { "error": "The server is missing its … key." }`.

Rate limiting needs no secret — it uses `visualpedia_rate_limits` + the
`visualpedia_rate_limit_hit()` SQL function (migration `20260910222057_rate_limit_fn.sql`).

---

## Deploy

Via the Supabase MCP (`deploy_edge_function`) or the CLI:

```bash
supabase functions deploy generate ensure-topic-image chat identify delete-account report-content \
  process-notebook-upload explain generate-notebook-illustration ensure-topic-layer \
  generate-cross-section generate-repair-guide regenerate-topic-image run-jobs \
  --project-ref llcdfbugfgvpbnebejlh
```

Keep `verify_jwt` on for all of them except `run-jobs` (set in `config.toml`).

### Putting the job queue live

Order matters: the functions call the database functions, so the migrations go first. They only add
things, and the old functions keep working on top of them.

1. Check that earlier migrations match the live history (`supabase migration list`); four were renamed.
2. Apply `20261224210100_job_queue_cron.sql`. (`20261224210000_job_queue.sql` has been live since 2026-12-25.)
3. Set the limits: `update visualpedia_app_config set images_per_minute = <OpenAI's limit>,
   daily_budget_usd = <your limit>;`. The defaults are 20 and $25. A new topic costs about $0.04.
4. Check the topic images bucket allows `image/webp` (Dashboard → Storage), then deploy every function,
   because all of them share `_shared/`.
5. Make one new topic and watch `select kind, step, status, attempts, error from visualpedia_jobs`.

### Putting private topics live

`20261226100000_private_topics.sql` limits topics to the person who made them, deletes them with the account, stops
people sharing a job and stops picture files being listed. Put the job queue live first (or at the same time).

1. Apply it and `20261226110000_topic_views.sql`, then deploy **every** function straight away. Until they are deployed, the old functions
   still accept other people's topic ids.
2. Release the matching app version, and publish the updated privacy policy.
3. With two accounts: a topic made in one must not appear in the other's search. Then delete a test account and
   check that its folders are gone from the topic images bucket.

### Putting report emails live

The migration and `report-content` have been live since 2026-12-25; only the emails are missing.

1. In Resend, make a key that can only send. In Supabase → Edge Functions → Secrets, add `RESEND_API_KEY`,
   `REPORT_EMAIL_TO` (who handles reports) and `REPORT_EMAIL_FROM` (an address on a domain verified in Resend,
   for example `Loupe <reports@your-domain>`).
2. Report a topic, check the email arrives, then restore the topic.

## Tests

`supabase/tests/jobs.test.ts` runs the real migrations in an in-process Postgres and the real worker
code against a fake OpenAI, including 100 people at once. Needs Deno, no Supabase account and no cost.
`reports.test.ts` does the same for reporting and hiding, with a fake mail service, and `own_key.test.ts`
for people's own OpenAI keys. `private_topics.test.ts` covers deleting an account with its topics and files. Run all
four after adding a migration:

```bash
deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/jobs.test.ts
deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/reports.test.ts
deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/own_key.test.ts
deno test -A --no-check --no-lock --node-modules-dir=none supabase/tests/private_topics.test.ts
```

## Local dev

```bash
supabase start
supabase functions serve --env-file supabase/functions/.env
# .env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, OPENAI_API_KEY

# smoke test (needs a real user JWT from a signed-in session)
curl -sX POST http://localhost:54321/functions/v1/identify \
  -H "Authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"imageBase64":"...","contentType":"image/jpeg"}'
```

## Related

- Migrations: `../migrations/20260910221923_server_side_pipeline_and_moderation.sql`,
  `../migrations/20260910222057_rate_limit_fn.sql`,
  `../migrations/20260913180000_notebooks.sql`,
  `../migrations/20260913180100_topic_explanations.sql`,
  `../migrations/20260913200000_notebook_illustrations.sql`
- Loupe-side docs: `Loupe/API.md` §0/§1d, `Loupe/BACKEND.md`, `Loupe/ARCHITECTURE.md`,
  `Loupe/docs/APP_STORE_SUBMISSION.md`, `Loupe/docs/PRICING.md` (notebook illustration cost)
