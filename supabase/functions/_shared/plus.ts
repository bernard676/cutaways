import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { HttpError } from "./auth.ts";

// For anything only Loupe Plus subscribers may use. If the plan can't be checked, the answer is no: what
// this guards costs money. The app shows the plan page when it sees the code.
export async function requirePlus(admin: SupabaseClient, userId: string): Promise<void> {
  const { data, error } = await admin.from("visualpedia_plus_members").select("expires_at")
    .eq("user_id", userId).maybeSingle();
  if (error) throw error;
  if (!data || new Date(data.expires_at) <= new Date()) {
    throw new HttpError(402, "Extra views are part of Loupe Plus.", "plus_required");
  }
}

// The plan's pictures for this month are used up (see `visualpedia_picture_allowance`).
export async function picturesUsedUp(admin: SupabaseClient, userId: string): Promise<HttpError> {
  const { data, error } = await admin.rpc("visualpedia_picture_allowance", { p_user: userId }).single<
    { allowance: number; resets_at: string }
  >();
  if (error) throw error;
  const day = new Date(data.resets_at).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  return new HttpError(402, `You've used this month's ${data.allowance} pictures. You get new ones on ${day}.`, "pictures_used_up");
}
