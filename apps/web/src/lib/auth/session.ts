/**
 * Session accessors used by route handlers and server components.
 *
 * Backed by better-auth (src/lib/auth/server.ts). The exported signatures are
 * the contract src/lib/api.ts and src/lib/authz.ts code against.
 *
 * `getCurrentUser` is wrapped in React's `cache()` so a server render that asks
 * several times — layout, page, a badge — resolves the session once per
 * request. The session cookie cache (60 s) keeps most of those resolutions off
 * the database entirely.
 */
import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "./server";
import type { SessionUser, UserRole } from "./types";

export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  constructor(message = "Sign in required") {
    super(message);
    this.name = "UnauthorizedError";
  }
}

/**
 * Map better-auth's session user onto Kiri's {@link SessionUser}. Exported for
 * tests and for the few places that already hold a better-auth user.
 */
export function toSessionUser(user: {
  id: string;
  email: string;
  name?: string | null;
  role?: string | null;
  displayName?: string | null;
  showAdult?: boolean | null;
  showSpoilers?: boolean | null;
  mustSetPassword?: boolean | null;
}): SessionUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName?.trim() || user.name?.trim() || user.email,
    role: normalizeRole(user.role),
    showAdult: user.showAdult ?? false,
    showSpoilers: user.showSpoilers ?? false,
    mustSetPassword: user.mustSetPassword ?? false,
  };
}

function normalizeRole(role: string | null | undefined): UserRole {
  return role === "admin" ? "admin" : "member";
}

/** True when the user has an active (non-expired) ban. */
export function isUserBanned(user: {
  banned?: boolean | null;
  banExpires?: Date | string | null;
}): boolean {
  if (!user.banned) return false;
  if (!user.banExpires) return true;
  const expiresAt = user.banExpires instanceof Date ? user.banExpires : new Date(user.banExpires);
  return Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() > Date.now();
}

/**
 * Resolve the session from an explicit header set. Used by `getCurrentUser`
 * and by anything holding a `Request` (route handler tests, the proxy's
 * server-side counterparts).
 */
export async function getUserFromHeaders(
  requestHeaders: Headers,
  options?: { disableCookieCache?: boolean },
): Promise<SessionUser | null> {
  const result = await auth.api.getSession({
    headers: requestHeaders,
    ...(options?.disableCookieCache ? { query: { disableCookieCache: true } } : {}),
  });
  if (!result?.user) return null;
  if (isUserBanned(result.user)) return null;
  return toSessionUser(result.user);
}

const getCachedUser = cache(async (): Promise<SessionUser | null> => {
  return getUserFromHeaders(await headers());
});

const getUncachedUser = cache(async (): Promise<SessionUser | null> => {
  return getUserFromHeaders(await headers(), { disableCookieCache: true });
});

/**
 * Resolve the current user from the request's session cookie, or null.
 * Pass `{ disableCookieCache: true }` on admin routes so role demotions and
 * bans take effect immediately instead of after the 60 s cookie-cache TTL.
 */
export async function getCurrentUser(options?: {
  disableCookieCache?: boolean;
}): Promise<SessionUser | null> {
  return options?.disableCookieCache ? getUncachedUser() : getCachedUser();
}

/**
 * Re-read the session from the database and rewrite the 60 s cookie cache
 * (better-auth's `nextCookies` plugin applies the Set-Cookie). Call after a
 * route changes a user field the session carries — otherwise the next few
 * requests still see the old `showAdult` / `displayName`.
 */
export async function refreshSessionCache(): Promise<void> {
  await auth.api.getSession({ headers: await headers(), query: { disableCookieCache: true } });
}

/** Like getCurrentUser for Server Component pages, redirecting to /login when signed out or expired. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/login");
  }
  return user;
}
