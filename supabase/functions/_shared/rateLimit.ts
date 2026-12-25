import { supabaseAdmin } from "./supabaseAdmin.ts";
import { HttpError } from "./auth.ts";

export interface RateLimitConfig {
  perHour?: number;
  perDay?: number;
  spends?: boolean;
}

// Per-user fixed-window rate limiting, backed by visualpedia_rate_limits via the
// visualpedia_rate_limit_hit() SQL function (atomic increment). Every configured window must
// pass. On trip, throws HttpError(429) — the client maps that to a friendly "try again later".
// AI actions (everything but `spends: false`) also stop once the whole app has reached its daily
// budget (`visualpedia_app_config.daily_budget_usd`).
export async function enforce(
  userId: string,
  bucket: string,
  config: RateLimitConfig,
): Promise<void> {
  const admin = supabaseAdmin();
  const checks: Array<{ window: number; max: number; label: string }> = [];
  if (config.perHour != null) {
    checks.push({ window: 3600, max: config.perHour, label: "hour" });
  }
  if (config.perDay != null) {
    checks.push({ window: 86400, max: config.perDay, label: "day" });
  }

  for (const check of checks) {
    const { data, error } = await admin.rpc("visualpedia_rate_limit_hit", {
      p_user: userId,
      p_bucket: bucket,
      p_window_seconds: check.window,
      p_max: check.max,
    });
    if (error) {
      // Without a working limit nothing caps the cost, so anything that spends money waits.
      console.error("rate limit check failed", { bucket, error: error.message });
      if (config.spends === false) return;
      throw new HttpError(503, "Loupe is having trouble right now. Try again shortly.");
    }
    if (data === false) {
      throw new HttpError(
        429,
        `You've reached the limit for this action (max ${check.max} per ${check.label}). Try again later.`,
      );
    }
  }
  if (config.spends !== false) await enforceBudget(bucket);
}

async function enforceBudget(bucket: string): Promise<void> {
  const { data, error } = await supabaseAdmin().rpc("visualpedia_budget").single<
    { spent_usd: number; budget_usd: number }
  >();
  if (error || !data) {
    console.error("budget check failed", { bucket, error: error?.message });
    throw new HttpError(503, "Loupe is having trouble right now. Try again shortly.");
  }
  const spent = Number(data.spent_usd), budget = Number(data.budget_usd);
  if (spent >= budget) {
    console.error("daily budget reached", { bucket, spent, budget });
    throw new HttpError(
      429,
      "Loupe has reached its limit for today. You can still open saved topics. Try again tomorrow.",
    );
  }
  if (spent >= budget * 0.8) console.warn("daily budget over 80%", { spent, budget });
}
