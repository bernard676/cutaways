import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { handleOptions, jsonResponse } from "../_shared/cors.ts";
import { HttpError, requireUser } from "../_shared/auth.ts";
import { supabaseAdmin } from "../_shared/supabaseAdmin.ts";
import { deletePictureFiles, topicPictureFiles } from "../_shared/topics.ts";

// POST (no body)
// Permanently deletes the caller's account (App Store guideline 5.1.1(v)).
// FK cascades from auth.users clean visualpedia_topics (with their parts, chats and reports) /
// _jobs / _generations / _bookmarks / _search_history / _chat_messages / _rate_limits / _user_blocks.
// The database can't delete files, so the topics' pictures are listed first and removed once the
// account is really gone. The client signs out locally after a 200.

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;

  try {
    const user = await requireUser(req);
    const admin = supabaseAdmin();

    const pictures = await topicPictureFiles(admin, user.id);
    const { error } = await admin.auth.admin.deleteUser(user.id);
    if (error) {
      console.error("delete-account: deleteUser failed", error.message);
      return jsonResponse({ error: "Could not delete the account. Please try again." }, 500);
    }

    // The account is gone either way, so the answer doesn't wait for the files.
    EdgeRuntime.waitUntil(deletePictureFiles(admin, pictures));
    console.log("delete-account: deleted user", user.id);
    return jsonResponse({ ok: true }, 200);
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    console.error("delete-account: unexpected error", String(err));
    return jsonResponse({ error: "Could not delete the account. Please try again." }, 500);
  }
});
