/**
 * GET /api/plugins/captures/pending?url=… — uncaptured pending chapters for
 * the series corresponding to the page the user currently has open in the
 * Kiri Browser Bridge extension.
 *
 * Authenticated by the instance's extension token (same bearer check as
 * POST /api/plugins/captures). Answers:
 *
 *   200 `{ matched, seriesId, seriesTitle, seriesUrl, awaitingCount, capturedPendingCount, chapters }`
 *   400 missing or oversized `url` query parameter
 *   401 no or wrong extension token
 *   404 no enabled capture plugin handles the host
 *   422 URL does not match a capture page pattern
 *   429 rate limited
 */
import { ApiError, badRequest, notFound, unauthorized, withPublic } from "@/lib/api";
import {
  MAX_CAPTURE_URL_LENGTH,
  type ExtensionPendingCapturesResponse,
} from "@/lib/contracts/plugins";
import { pendingCapturesForUrl } from "@/lib/plugins/captures";
import { hasValidExtensionToken } from "@/lib/plugins/extension-token";
import { checkRateLimit, rateLimitedResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

const RATE_LIMIT = { capacity: 120, refillPerSecond: 2 } as const;

export const GET = withPublic(
  {},
  async ({ req }): Promise<ExtensionPendingCapturesResponse | Response> => {
    if (!hasValidExtensionToken(req.headers)) {
      throw unauthorized("A valid Kiri extension token is required");
    }
    const gate = checkRateLimit("plugins:captures-pending", RATE_LIMIT);
    if (!gate.allowed) return rateLimitedResponse(gate.retryAfterMs);

    const url = req.nextUrl.searchParams.get("url")?.trim() ?? "";
    if (url === "" || url.length > MAX_CAPTURE_URL_LENGTH) {
      throw badRequest("Query parameter 'url' must be a non-empty URL");
    }

    const result = await pendingCapturesForUrl(url);
    if (!result.ok) {
      if (result.reason === "unknown-host") {
        throw notFound("Capture plugin for that host");
      }
      throw new ApiError(
        422,
        "NOT_A_CAPTURE_PAGE",
        "That page is not one the plugin reads (no capture pattern matches it)",
      );
    }

    return result.response;
  },
);
