# Visualpedia Edge Functions

Server-side pipeline for the Loupe / Visualpedia apps. Added 2026-09-10 in the Loupe
`security-hardening` pass: the AI generation, chat, and image-identification pipeline used to
run in the client (with the Anthropic + Gemini keys embedded in the app binary). It now runs
here, behind the user's JWT, with the provider keys held as function secrets.

- **Runtime:** Deno (Supabase Edge Functions).
- **DB access:** service role (`_shared/supabaseAdmin.ts`) — bypasses RLS. All knowledge-graph
  writes go through this; the client has no INSERT/UPDATE policies on those tables.
- **Auth:** every function is deployed with `verify_jwt = true`. `_shared/auth.ts:requireUser`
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
Inserts a `visualpedia_generations` row (`status: understanding`) and returns immediately, then
runs the pipeline in `EdgeRuntime.waitUntil`:

1. `knowledge` — Anthropic tool call, schema `_shared/knowledge.ts:KNOWLEDGE_JSON_SCHEMA`
2. `components` — insert topic + components + relationships (service role, `created_by = user`)
3. `image` — Gemini infographic (`_shared/infographicPrompt.ts`) → upload to
   `visualpedia-topic-images/{topicId}.png` → set `image_url` / `image_storage_path`
4. hotspot detection — Anthropic vision → `visualpedia_components.metadata.bbox`
5. `finalizing` → `complete` (with `topic_id`), or `failed` (with `error`)

The client polls the `visualpedia_generations` row (RLS `select_own`) and maps `status` to its
progress UI. Rate limit: **10/hour, 40/day** per user.

### `ensure-topic-image` — backfill a missing infographic
```
POST { topicId: string }
→ 200 { imageUrl: string, alreadyHadImage: bool }
```
No-ops if the topic already has an image. Any authenticated user may call it (matches the old
client behaviour). Rate limit: **10/hour, 40/day**.

### `chat` — tutor chat about a topic
```
POST { topicId: string, message: string (≤4000), componentId?: string }
→ 200 { reply: string }
```
Builds the system prompt (topic + optional component + last 12 messages), persists the user
row, calls Claude, persists the assistant row (or a canned apology row + a 502 on model
failure). The client only *reads* history (RLS `select_own`). Rate limit: **60/hour**.

### `identify` — name the subject in a photo
```
POST { imageBase64: string (≤~6.7 MB → ~5 MB decoded), contentType: "image/jpeg"|"image/png"|"image/webp"|"image/gif" }
→ 200 { label: string|null, detail: string|null, alternatives: string[] }
```
Anthropic vision. `label` is null when the photo isn't a nameable physical subject. Rate
limit: **30/hour**. (The client downscales to a 1024px JPEG before sending.)

### `delete-account` — permanent account deletion (App Store 5.1.1(v))
```
POST (no body)
→ 200 { ok: true }
```
`auth.admin.deleteUser(userId)`. FK cascades clean the user's private rows
(`visualpedia_generations` / `_bookmarks` / `_search_history` / `_chat_messages` /
`_rate_limits` / `_user_blocks`; `_content_reports.reporter_id` → null).
`visualpedia_topics.created_by` is `on delete set null`, so topics the user created stay in
the public library, anonymized. The client signs out locally after a 200. No rate limit.

### `report-content` — UGC moderation report (App Store 1.2)
```
POST { topicId: string, reason: "inaccurate"|"offensive"|"spam"|"sexual"|"violent"|"other", detail?: string (≤2000) }
→ 200 { ok: true }
```
Inserts into `visualpedia_content_reports` (`status: open`). Rate limit: **20/hour, 60/day**.

> **Triage:** `select * from visualpedia_content_reports where status = 'open' order by created_at;`
> must be reviewed within 24h. To act on one: delete the topic row, or (fast follow) add a
> `visibility`/`hidden` column and flip it.

---

## Shared modules (`_shared/`)

| File | Purpose | Ported from |
|---|---|---|
| `cors.ts` | permissive CORS + `jsonResponse` helper | — |
| `supabaseAdmin.ts` | service-role client factory + bucket constant | — |
| `auth.ts` | `requireUser(req)` → `{id, email}` or 401; `HttpError` | — |
| `rateLimit.ts` | `enforce(userId, bucket, {perHour, perDay})` via `visualpedia_rate_limit_hit()` | — |
| `errors.ts` | `ApiError`, `throwClean`, `GENERIC_ERROR_MESSAGE` | `Loupe AI/AIError.swift` |
| `anthropic.ts` | Messages API client + `visionAskJSON` + `extractJSON` | `AnthropicClient.swift` / `VisionClient.swift` |
| `gemini.ts` | `generateImage(knowledge)` | `GeminiClient.swift` |
| `knowledge.ts` | `SYSTEM_PROMPT`, `KNOWLEDGE_JSON_SCHEMA`, `generateKnowledge` | `KnowledgeGenerator.swift` |
| `infographicPrompt.ts` | `buildInfographicPrompt(knowledge)` | `InfographicPrompt.swift` |
| `hotspots.ts` | `detectHotspots`, `clampBox` | `HotspotDetector.swift` |
| `slug.ts` | `makeSlug`, `uniqueSlug` | `Slug.swift` + `GenerationPipeline.uniqueSlug` |
| `pipeline.ts` | `runGenerationPipeline`, `ensureTopicImage` | `Services/GenerationPipeline.swift` |

Models: `claude-sonnet-5` (text + vision), `gemini-3-pro-image-preview` ("Nano Banana Pro").

---

## Secrets

Set in **Dashboard → Edge Functions → Secrets** or the CLI:

```bash
supabase secrets set --project-ref llcdfbugfgvpbnebejlh \
  ANTHROPIC_API_KEY=sk-ant-... \
  GEMINI_API_KEY=...
```

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically for deployed
functions (only needed explicitly for `supabase functions serve`, in `supabase/functions/.env`).

> ⚠️ The keys that shipped in the old client builds (`sk-ant-api03-d1FIL7…`, `AQ.Ab8RN6…`)
> are **compromised** — rotate them before setting the secrets. Until the secrets are set,
> every AI function returns `500 { "error": "The server is missing its … key." }`.

Rate limiting needs no secret — it uses `visualpedia_rate_limits` + the
`visualpedia_rate_limit_hit()` SQL function (migration `20260910222057_rate_limit_fn.sql`).

---

## Deploy

Via the Supabase MCP (`deploy_edge_function`) or the CLI:

```bash
supabase functions deploy generate ensure-topic-image chat identify delete-account report-content \
  --project-ref llcdfbugfgvpbnebejlh
```

Keep `verify_jwt` on for all of them.

## Local dev

```bash
supabase start
supabase functions serve --env-file supabase/functions/.env
# .env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY

# smoke test (needs a real user JWT from a signed-in session)
curl -sX POST http://localhost:54321/functions/v1/identify \
  -H "Authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"imageBase64":"...","contentType":"image/jpeg"}'
```

## Related

- Migrations: `../migrations/20260910221923_server_side_pipeline_and_moderation.sql`,
  `../migrations/20260910222057_rate_limit_fn.sql`
- Loupe-side docs: `Loupe/API.md` §0, `Loupe/BACKEND.md`, `Loupe/ARCHITECTURE.md`,
  `Loupe/docs/APP_STORE_SUBMISSION.md`
