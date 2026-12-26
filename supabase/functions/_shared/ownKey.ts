import { HttpError } from "./auth.ts";

// A person's own OpenAI key, sent by the app in the request body as `openaiKey` and used for that
// one request. It is in the body because request logs can include headers. Never store or log it,
// and never pass it to `runJobs`: the queue works on other people's topics too.

export function readOwnKey(body: Record<string, unknown>): string | null {
  const key = body.openaiKey;
  if (key == null || key === "") return null;
  if (typeof key !== "string" || !/^sk-(?!ant-)[\x21-\x7e]{1,400}$/.test(key)) throw rejected();
  return key;
}

const rejected = () =>
  new HttpError(402, "OpenAI didn't accept your key. Replace it in Settings.", "own_key_rejected");

// The problems only the key's owner can solve. Anything else (busy, down) is handled like a failure
// on Loupe's own key. None of these is a 401, which the app reads as "your Loupe session expired".
export function throwIfKeyProblem(status: number, body: string): void {
  if (/insufficient_quota|billing_hard_limit_reached|billing_not_active/.test(body)) {
    throw new HttpError(402, "Your OpenAI account is out of credit.", "own_key_out_of_credit");
  }
  if (status === 401 || status === 403 || body.includes("model_not_found")) throw rejected();
}
