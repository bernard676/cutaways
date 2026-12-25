import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { TOPIC_IMAGES_BUCKET } from "./supabaseAdmin.ts";
import { type GeneratedKnowledge, generateKnowledge } from "./knowledge.ts";
import type { GeneratedImage } from "./openaiImage.ts";
import { DEFAULT_ILLUSTRATION_STYLE, type IllustrationStyle } from "./infographicPrompt.ts";
import {
  detectAndStoreHotspots,
  drawVariant,
  loadTopicForImaging,
  missingPictures,
  persistKnowledge,
} from "./pipeline.ts";
import { ApiError, GENERIC_ERROR_MESSAGE } from "./errors.ts";

// The queue worker. The database (migration `job_queue`) decides what may run next and when; a
// worker claims one step, does it, saves the result, and claims again. A worker can be stopped at
// any point: its claim expires and another worker repeats only the step it was on.

interface Job {
  id: string;
  kind: "generate" | "picture";
  step: "knowledge" | "image" | "hotspots";
  topic_id: string | null;
  user_id: string | null;
  attempts: number;
  lock_token: string;
  payload: {
    query?: string;
    parentContext?: string | null;
    style?: IllustrationStyle;
    knowledge?: GeneratedKnowledge;
    variant?: string;
  };
}

const LEASE_SECONDS = 100; // longer than the slowest provider timeout plus the upload
const MAX_ATTEMPTS = 6;

// An Edge worker is stopped after 150 s (free plan) or 2 s of CPU time, so it stops claiming well
// before either and hands over to a fresh one.
const LIMITS = { claimForMs: 75_000, maxSteps: 6, maxIdleMs: 60_000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runJobs(admin: SupabaseClient, limits = LIMITS): Promise<void> {
  // Lets pg_cron find the worker function. Only the first worker ever has something to write.
  await admin.from("visualpedia_app_config").update({ runner_url: runnerUrl() })
    .eq("id", true).is("runner_url", null);

  const started = Date.now();
  let steps = 0;
  let idleMs = 0;
  while (steps < limits.maxSteps && Date.now() - started < limits.claimForMs) {
    const { data, error } = await admin.rpc("visualpedia_claim_job", { p_lease_seconds: LEASE_SECONDS });
    if (error) {
      console.error("jobs: claim failed", error.message);
      return; // pg_cron starts another worker within a minute
    }
    if (data.job) {
      steps++;
      idleMs = 0;
      await runStep(admin, data.job as Job);
      continue;
    }
    if (data.wait_ms == null || idleMs >= limits.maxIdleMs) return;
    const ms = Math.min(data.wait_ms, 4000) + Math.random() * 1000;
    idleMs += ms;
    await sleep(ms);
  }
  await startWorker(admin);
}

async function runStep(admin: SupabaseClient, job: Job): Promise<void> {
  try {
    if (job.step === "knowledge") return await stepKnowledge(admin, job);
    if (job.step === "image") return await stepImage(admin, job);
    return await stepHotspots(admin, job);
  } catch (err) {
    // Anything that isn't a clear refusal (a timeout, a dropped connection) is worth another try.
    const retryable = err instanceof ApiError ? err.retryable : true;
    const message = err instanceof ApiError ? err.message : GENERIC_ERROR_MESSAGE;
    console.error("jobs: step failed", { job: job.id, step: job.step, attempt: job.attempts, err: String(err) });
    if (retryable && job.attempts < MAX_ATTEMPTS) {
      const base = err instanceof ApiError && err.status === 429 ? 10 : 3;
      const delay = Math.ceil(Math.min(60, base * 2 ** (job.attempts - 1)) * (1 + Math.random() * 0.3));
      await call(admin, "visualpedia_retry_job", {
        p_job: job.id, p_token: job.lock_token, p_delay_seconds: delay, p_error: message,
      });
    } else {
      await call(admin, "visualpedia_fail_job", { p_job: job.id, p_token: job.lock_token, p_error: message });
    }
  }
}

async function stepKnowledge(admin: SupabaseClient, job: Job): Promise<void> {
  const { query = "", parentContext, style = DEFAULT_ILLUSTRATION_STYLE } = job.payload;
  if (job.attempts === 1) await setStatus(admin, job.id, "knowledge");
  let knowledge = job.payload.knowledge;
  if (!knowledge) {
    knowledge = await generateKnowledge(query, parentContext, job.user_id);
    // Save it before anything else can go wrong: it is the part a retry should not pay for twice.
    const payload = { ...job.payload, knowledge };
    if (!await advance(admin, job, "knowledge", { payload, keep: true })) return;
    job.payload = payload;
  }
  await setStatus(admin, job.id, "components");
  await persistKnowledge(admin, job.id, knowledge, job.user_id, style);
  await advance(admin, job, "image", { topicId: job.id });
}

async function stepImage(admin: SupabaseClient, job: Job): Promise<void> {
  const variant = job.payload.variant ?? "main";
  const image = await drawVariant(admin, job.topic_id!, variant, job.user_id);
  if (variant !== "main") return await finish(admin, job);
  if (await advance(admin, job, "hotspots", { keep: true })) await stepHotspots(admin, job, image);
}

async function stepHotspots(admin: SupabaseClient, job: Job, drawn?: GeneratedImage): Promise<void> {
  const { topic, components } = await loadTopicForImaging(admin, job.topic_id!);
  try {
    await detectAndStoreHotspots(admin, drawn ?? await download(admin, topic), components, job.user_id);
  } catch (err) {
    // Tappable parts are a bonus; the topic is complete without them.
    console.warn("jobs: hotspots failed", { topic: job.topic_id, err: String(err) });
  }
  await finish(admin, job, missingFor(topic));
}

// deno-lint-ignore no-explicit-any
function missingFor(topic: any): string[] {
  return missingPictures(
    topic.image_style ?? DEFAULT_ILLUSTRATION_STYLE,
    topic.style_images ?? {},
    topic.cross_section_images ?? {},
  );
}

async function download(admin: SupabaseClient, topic: Record<string, unknown>): Promise<GeneratedImage> {
  const { data, error } = await admin.storage.from(TOPIC_IMAGES_BUCKET)
    .download(topic.image_storage_path as string);
  if (error || !data) throw error ?? new Error("image download failed");
  return { bytes: new Uint8Array(await data.arrayBuffer()), contentType: data.type || "image/webp" };
}

// Queues whatever this topic is missing and waits for the main illustration only.
export async function ensureTopicImage(
  admin: SupabaseClient,
  topicId: string,
  userId?: string | null,
): Promise<{ imageUrl: string; alreadyHadImage: boolean; pending: number }> {
  const { topic } = await loadTopicForImaging(admin, topicId);
  const alreadyHadImage = topic.image_url != null;
  let variants = missingFor(topic);
  if (!alreadyHadImage) {
    // Its own generation may still be on the way to the picture; otherwise that job died.
    const { data: job, error } = await admin.from("visualpedia_jobs").select("id")
      .eq("id", topicId).in("status", ["queued", "running"]).maybeSingle();
    if (error) throw error;
    variants = job ? [] : ["main"]; // the extras follow once the main picture is done
  }
  const pending = variants.length === 0 ? 0 : Number(
    await call(admin, "visualpedia_enqueue_pictures", {
      p_topic: topicId, p_user: userId ?? null, p_variants: variants,
    }) ?? 0,
  );
  if (alreadyHadImage) {
    if (pending > 0) EdgeRuntime.waitUntil(runJobs(admin));
    return { imageUrl: topic.image_url as string, alreadyHadImage, pending };
  }

  EdgeRuntime.waitUntil(runJobs(admin));
  const deadline = Date.now() + 120_000; // the request itself may take at most 150 s
  while (Date.now() < deadline) {
    await sleep(2000);
    const { data } = await admin.from("visualpedia_topics").select("image_url").eq("id", topicId).maybeSingle();
    if (data?.image_url) return { imageUrl: data.image_url, alreadyHadImage, pending: 1 };
  }
  throw new ApiError("The illustration is still in line. Check back in a minute.", "image", "Loupe", 429, true);
}

async function setStatus(admin: SupabaseClient, jobId: string, status: string): Promise<void> {
  const { error } = await admin.from("visualpedia_generations").update({ status })
    .eq("job_id", jobId).not("status", "in", "(complete,failed)");
  if (error) console.warn("jobs: status update failed", { jobId, status, error: error.message });
}

// deno-lint-ignore no-explicit-any
async function call(admin: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<any> {
  const { data, error } = await admin.rpc(fn, args);
  if (error) throw error;
  return data;
}

function advance(
  admin: SupabaseClient,
  job: Job,
  step: Job["step"],
  opts: { topicId?: string; payload?: Job["payload"]; keep?: boolean },
): Promise<boolean> {
  return call(admin, "visualpedia_advance_job", {
    p_job: job.id,
    p_token: job.lock_token,
    p_step: step,
    p_topic: opts.topicId ?? null,
    p_payload: opts.payload ?? job.payload,
    p_keep: opts.keep ?? false,
    p_lease_seconds: LEASE_SECONDS,
  });
}

async function finish(admin: SupabaseClient, job: Job, extras: string[] = []): Promise<void> {
  await call(admin, "visualpedia_finish_job", { p_job: job.id, p_token: job.lock_token, p_extras: extras });
}

const runnerUrl = () => `${Deno.env.get("SUPABASE_URL")}/functions/v1/run-jobs`;

// Starts a fresh worker to carry on.
async function startWorker(admin: SupabaseClient): Promise<void> {
  try {
    const { data } = await admin.from("visualpedia_app_config").select("runner_secret").single();
    if (!data) return;
    const res = await fetch(runnerUrl(), { method: "POST", headers: { "x-runner-secret": data.runner_secret } });
    if (!res.ok) console.warn("jobs: could not start the next worker", res.status);
  } catch (err) {
    console.warn("jobs: could not start the next worker", String(err));
  }
}
