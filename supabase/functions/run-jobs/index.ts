import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { runJobs } from "../_shared/jobs.ts";

// Starts a queue worker. Called by pg_cron once a minute when work is due, and by a worker that is
// running out of time. Deployed with verify_jwt = false: the caller proves itself with the secret in
// visualpedia_app_config, which allows this and nothing else.
Deno.serve(async (req) => {
  const secret = req.headers.get("x-runner-secret");
  if (!secret) return new Response(null, { status: 401 });

  const admin = supabaseAdmin();
  const { data } = await admin.from("visualpedia_app_config").select("runner_secret").single();
  if (!data || data.runner_secret !== secret) return new Response(null, { status: 401 });

  EdgeRuntime.waitUntil(runJobs(admin));
  return new Response(null, { status: 202 });
});
