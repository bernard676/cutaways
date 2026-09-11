import { supabaseAdmin } from "./supabaseAdmin.ts";
import { HttpError } from "./auth.ts";

export interface RateLimitConfig {
  perHour?: number;
  perDay?: number;
}

// Per-user fixed-window rate limiting, backed by visualpedia_rate_limits via the
// visualpedia_rate_limit_hit() SQL function (atomic increment). Every configured window must
// pass. On trip, throws HttpError(429) — the client maps that to a friendly "try again later".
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
      // Fail open on an infra error rather than blocking a legitimate user, but log it.
      console.error("rate limit check failed", { bucket, error: error.message });
      return;
    }
    if (data === false) {
      throw new HttpError(
        429,
        `You've reached the limit for this action (max ${check.max} per ${check.label}). Try again later.`,
      );
    }
  }
}
