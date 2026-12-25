import { supabaseAdmin } from "./supabaseAdmin.ts";
import { ApiError } from "./errors.ts";

const MAX_WAIT_MS = 45_000;

// Waits for one of the image requests the provider allows per minute (`visualpedia_app_config`).
export async function waitForImageSlot(): Promise<void> {
  const admin = supabaseAdmin();
  const deadline = Date.now() + MAX_WAIT_MS;
  while (true) {
    const { data, error } = await admin.rpc("visualpedia_take_image_slot");
    if (error) {
      console.error("image slot check failed", error.message);
      throw new ApiError("Couldn't start the drawing. Try again.", "image", "Loupe", 503, true);
    }
    if (data === true) return;
    if (Date.now() > deadline) {
      throw new ApiError(
        "Lots of pictures are being drawn right now. Try again in a minute.",
        "image",
        "Loupe",
        429,
        true,
      );
    }
    await new Promise((r) => setTimeout(r, 2000 + Math.random() * 2000));
  }
}
