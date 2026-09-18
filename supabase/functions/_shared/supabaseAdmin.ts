import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";

// Service-role client. Bypasses RLS — every knowledge-graph write in the pipeline goes through
// this. SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected automatically for deployed
// functions; for `supabase functions serve` they must be in supabase/functions/.env.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  throw new Error("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set");
}

export function supabaseAdmin(): SupabaseClient {
  return createClient(SUPABASE_URL!, SERVICE_ROLE_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export const TOPIC_IMAGES_BUCKET = "visualpedia-topic-images";
export const NOTEBOOK_UPLOADS_BUCKET = "visualpedia-notebook-uploads";
export const NOTEBOOK_ILLUSTRATIONS_BUCKET = "visualpedia-notebook-illustrations";
