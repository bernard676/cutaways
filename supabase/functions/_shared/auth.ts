import { supabaseAdmin } from "./supabaseAdmin.ts";

export class HttpError extends Error {
  // `code` lets the app react to one particular problem without reading the message.
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

export interface AuthedUser {
  id: string;
  email: string | null;
}

// Reads `Authorization: Bearer <jwt>` and verifies it against the auth server. The functions
// are deployed with verify_jwt = true, so the platform already rejects a missing/garbage token
// at the edge; this additionally resolves the concrete user id the pipeline writes as.
export async function requireUser(req: Request): Promise<AuthedUser> {
  const header = req.headers.get("Authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : "";
  if (!token) throw new HttpError(401, "Missing bearer token");

  const { data, error } = await supabaseAdmin().auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, "Invalid or expired session");

  return { id: data.user.id, email: data.user.email ?? null };
}
