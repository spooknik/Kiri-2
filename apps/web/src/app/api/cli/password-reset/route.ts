/**
 * POST /api/cli/password-reset — mint a reset link for any account, including
 * an admin's own. Called only by `reset-password.mjs` from inside the
 * container; authenticated by an APP_SECRET-derived signature
 * (src/lib/auth/cli-signature.ts), not a session, so it is listed in
 * src/lib/auth/public-paths.ts.
 */
import { z } from "zod";
import { badRequest, notFound, readTextWithin, unauthorized, withPublic } from "@/lib/api";
import { CLI_SIGNATURE_HEADER, verifyCliRequest } from "@/lib/auth/cli-signature";
import { createPasswordReset } from "@/lib/auth/password-reset";
import { limitAuthAttempt } from "@/lib/auth/rate-limits";
import { getEnv } from "@/lib/env";
import { normalizeEmail } from "@/lib/invites";
import { prisma } from "@/lib/prisma";
import { rateLimitedResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4096;
const REPLAY_TTL_MS = 10 * 60 * 1000;
const usedSignatures = new Map<string, number>();

function recordSignatureIfFresh(signature: string, now: number): boolean {
  for (const [key, seenAt] of usedSignatures) {
    if (now - seenAt > REPLAY_TTL_MS) usedSignatures.delete(key);
  }
  if (usedSignatures.has(signature)) return false;
  usedSignatures.set(signature, now);
  return true;
}

const bodySchema = z.object({ email: z.email() });

export const POST = withPublic({}, async ({ req }) => {
  const limit = limitAuthAttempt({ scope: "/cli/password-reset", headers: req.headers });
  if (!limit.allowed) {
    return rateLimitedResponse(limit.retryAfterMs);
  }

  const signature = req.headers.get(CLI_SIGNATURE_HEADER);
  if (!signature || signature.length > 256) {
    throw unauthorized("Invalid or expired CLI signature");
  }

  const raw = await readTextWithin(req, MAX_BODY_BYTES);
  if (!verifyCliRequest(getEnv().APP_SECRET, signature, raw)) {
    throw unauthorized("Invalid or expired CLI signature");
  }
  if (!recordSignatureIfFresh(signature, Date.now())) {
    throw unauthorized("CLI signature has already been used");
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw badRequest("Body must be JSON");
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) throw badRequest("Expected { email }");

  const user = await prisma.user.findUnique({
    where: { email: normalizeEmail(parsed.data.email) },
    select: { id: true },
  });
  if (!user) throw notFound("User with that email");

  const created = await createPasswordReset({ userId: user.id, actorId: null, via: "cli" });
  return { email: created.email, url: created.url, expiresAt: created.expiresAt.toISOString() };
});
