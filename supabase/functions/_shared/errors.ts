// Port of Loupe's AI/AIError.swift.
//
// GENERIC_ERROR_MESSAGE is the only provider-failure text a user should see for a whole-
// generation failure. ApiError.message is provider-specific — it goes to logs and to
// visualpedia_generations.error and to the smaller in-place retry affordances.

export const GENERIC_ERROR_MESSAGE =
  "Oops! Something went wrong. Would you like to try again?";

export class ApiError extends Error {
  constructor(
    message: string,
    public scope: string,
    public provider: string,
    public status: number,
    public retryable: boolean,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// Route every non-2xx provider response through this. Logs the first 4 KB (unless silent),
// classifies retryability, throws a friendly ApiError.
// Models sometimes wrap JSON in prose or a ```json fence despite the instruction.
export function extractJSONText(text: string): string {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

export function throwClean(opts: {
  scope: string;
  provider: string;
  status: number;
  url?: string;
  body: string;
  silent?: boolean;
}): never {
  const { scope, provider, status, url, body, silent } = opts;
  const quotaExceeded = body.includes("insufficient_quota");

  if (!silent) {
    console.error(
      `[${scope}] ${provider} HTTP ${status} on ${url ?? "(unknown url)"}`,
      body.slice(0, 4000),
    );
  }

  const retryable = !quotaExceeded && (status === 429 || status >= 500);
  throw new ApiError(
    friendlyMessage(provider, status, quotaExceeded),
    scope,
    provider,
    status,
    retryable,
  );
}

function friendlyMessage(
  provider: string,
  status: number,
  quotaExceeded: boolean,
): string {
  if (status === 401 || status === 403) {
    return `${provider} rejected the request — the server API key needs attention.`;
  }
  if (quotaExceeded) {
    return `${provider} has run out of billing quota — check your plan/billing.`;
  }
  if (status === 429) {
    return `${provider} is rate-limiting requests right now. Try again in a moment.`;
  }
  if (status >= 500) {
    return `${provider} is temporarily unavailable. Try again shortly.`;
  }
  return `Something went wrong talking to ${provider}. Try again.`;
}
