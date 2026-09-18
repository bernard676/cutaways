import { supabaseAdmin } from "./supabaseAdmin.ts";

// Logs one row per OpenAI call to visualpedia_api_usage so Settings can show the signed-in
// user's running API cost (see 20260918200000_api_usage_tracking.sql). Best-effort: a logging
// failure never fails the caller's actual request.
//
// Prices are USD per 1M tokens, read from env so they can be kept in sync with OpenAI's
// published pricing without a redeploy of the calling code. Fallbacks match docs/PRICING.md's
// documented rates for gpt-4.1 (text) and gpt-image-2.5-flare (image) -- update both if the
// server switches models or OpenAI repriced.

function priceFromEnv(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  const parsed = raw != null ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

const TEXT_INPUT_PER_1M = priceFromEnv("OPENAI_TEXT_INPUT_COST_PER_1M", 2.0);
const TEXT_OUTPUT_PER_1M = priceFromEnv("OPENAI_TEXT_OUTPUT_COST_PER_1M", 8.0);
const IMAGE_INPUT_PER_1M = priceFromEnv("OPENAI_IMAGE_INPUT_COST_PER_1M", 5.0);
const IMAGE_OUTPUT_PER_1M = priceFromEnv("OPENAI_IMAGE_OUTPUT_COST_PER_1M", 30.0);

export function textCostUSD(inputTokens: number, outputTokens: number): number {
  return (inputTokens / 1_000_000) * TEXT_INPUT_PER_1M +
    (outputTokens / 1_000_000) * TEXT_OUTPUT_PER_1M;
}

export function imageCostUSD(inputTokens: number, outputTokens: number): number {
  return (inputTokens / 1_000_000) * IMAGE_INPUT_PER_1M +
    (outputTokens / 1_000_000) * IMAGE_OUTPUT_PER_1M;
}

export async function logApiUsage(opts: {
  userId?: string | null;
  scope: string;
  model: string;
  kind: "text" | "image";
  inputTokens: number;
  outputTokens: number;
}): Promise<void> {
  const { userId, scope, model, kind, inputTokens, outputTokens } = opts;
  if (!userId) return;
  const costUsd = kind === "image"
    ? imageCostUSD(inputTokens, outputTokens)
    : textCostUSD(inputTokens, outputTokens);

  try {
    const { error } = await supabaseAdmin().from("visualpedia_api_usage").insert({
      user_id: userId,
      scope,
      model,
      kind,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: costUsd,
    });
    if (error) console.warn("apiUsage: insert failed", { scope, error: error.message });
  } catch (err) {
    console.warn("apiUsage: insert threw", { scope, err: String(err) });
  }
}
