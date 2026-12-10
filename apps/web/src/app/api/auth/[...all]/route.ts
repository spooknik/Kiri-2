/**
 * better-auth's own endpoints: /api/auth/sign-in/email, /sign-up/email,
 * /sign-out, /get-session, and so on.
 *
 * The sibling static routes (/api/auth/cf, /api/auth/claim-invite) take
 * precedence over this catch-all, which is how Kiri adds its two custom
 * sign-in paths without forking the router.
 *
 * better-auth's mounted `/api/auth/admin/*` endpoints (impersonate-user,
 * set-user-password, set-role, ban-user, remove-user, …) are blocked here so
 * every admin operation goes through Kiri's audited `/api/admin/*` routes with
 * self-reset protection, last-admin guardrails, and PRIVATE series isolation.
 */
import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth/server";

const handler = toNextJsHandler(auth);

function isBlockedAuthPath(req: Request): boolean {
  let pathname: string;
  try {
    pathname = new URL(req.url).pathname;
  } catch {
    return false;
  }
  return pathname === "/api/auth/admin" || pathname.startsWith("/api/auth/admin/");
}

function notFoundResponse(): Response {
  return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }), {
    status: 404,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(req: Request): Promise<Response> {
  if (isBlockedAuthPath(req)) return notFoundResponse();
  return handler.GET(req);
}

export async function POST(req: Request): Promise<Response> {
  if (isBlockedAuthPath(req)) return notFoundResponse();
  return handler.POST(req);
}
