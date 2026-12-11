/**
 * POST /api/plugins/captures — page ingest from the Kiri Browser Bridge
 * (capture mode, docs/CAPTURE-MODE.md §12).
 *
 * The extension posts `{ url, html, capturedAt, userAgent }` for a page the
 * user opened on a host a capture plugin declares. Answers:
 *
 *   200 `{ matched: "series" | "chapter" | null, seriesTitle?, queued }`
 *       — stored (or identical to what was stored); `matched: null` means no
 *       series uses the page yet, and it is kept for when one does.
 *       `seriesTitle` names a SHARED series only: the token is instance-wide,
 *       so a PRIVATE series is synced but never revealed
 *   401 no or wrong extension token
 *   404 no enabled capture plugin handles the host (the extension stops
 *       sending for it)
 *   413 body or page too large
 *   422 the path matches none of the plugin's page patterns
 *       (`NOT_A_CAPTURE_PAGE`), or the page is a Cloudflare challenge
 *       (`CHALLENGE_PAGE`) that must not overwrite a good capture
 *   429 rate limited
 *   507 the plugin's capture storage is full
 *
 * Order matters: the token is checked first and the rate limit second, both
 * before a byte of the (up to 8 MiB) body is read; then the body is read with
 * a hard streaming cap.
 */
import {
  ApiError,
  badRequest,
  notFound,
  payloadTooLarge,
  readTextWithin,
  unauthorized,
  withPublic,
} from "@/lib/api";
import {
  MAX_CAPTURE_HTML_LENGTH,
  extensionCaptureSchema,
  type ExtensionCaptureResponse,
} from "@/lib/contracts/plugins";
import { captureKeyFor } from "@/lib/plugins/capture-url";
import { ingestCapture } from "@/lib/plugins/captures";
import { hasValidExtensionToken } from "@/lib/plugins/extension-token";
import { evictResolveCache } from "@/lib/plugins/resolve";
import { checkRateLimit, rateLimitedResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Body cap. The page itself is at most 5 MB of UTF-8; JSON escaping of quotes,
 * backslashes and control characters adds to that, so the envelope gets room.
 */
const MAX_CAPTURE_BODY_BYTES = 8 * 1024 * 1024;

/** One token for the whole instance: a burst of a minute's clicking, then 1/s. */
const RATE_LIMIT = { capacity: 60, refillPerSecond: 1 } as const;

export const POST = withPublic(
  {},
  async ({ req }): Promise<ExtensionCaptureResponse | Response> => {
    if (!hasValidExtensionToken(req.headers)) {
      throw unauthorized("A valid Kiri extension token is required");
    }
    const gate = checkRateLimit("plugins:captures", RATE_LIMIT);
    if (!gate.allowed) return rateLimitedResponse(gate.retryAfterMs);

    const text = await readTextWithin(req, MAX_CAPTURE_BODY_BYTES);
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
    }
    // An oversized page (in UTF-8 bytes) is a 413 whatever else is wrong with it.
    const html =
      typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["html"] : null;
    if (typeof html === "string" && Buffer.byteLength(html, "utf8") > MAX_CAPTURE_HTML_LENGTH) {
      throw payloadTooLarge(MAX_CAPTURE_HTML_LENGTH);
    }
    const parsed = extensionCaptureSchema.safeParse(raw);
    if (!parsed.success) {
      throw badRequest(
        "Invalid capture",
        parsed.error.issues.map((issue) => issue.message),
      );
    }

    const result = await ingestCapture({
      url: parsed.data.url,
      html: parsed.data.html,
      capturedAt: parsed.data.capturedAt,
    });
    if (!result.ok) {
      switch (result.reason) {
        case "unknown-host":
          throw notFound("Capture plugin for that host");
        case "not-a-capture-page":
          throw new ApiError(
            422,
            "NOT_A_CAPTURE_PAGE",
            "That page is not one the plugin reads (no capture pattern matches it)",
          );
        case "challenge":
          throw new ApiError(
            422,
            "CHALLENGE_PAGE",
            "That is a Cloudflare challenge page, not the site's page; it was not stored",
          );
        case "too-large":
          throw payloadTooLarge(MAX_CAPTURE_HTML_LENGTH);
        case "storage-full":
          throw new ApiError(
            507,
            "STORAGE_FULL",
            "This plugin's captured pages have reached their storage limit; sync or remove series to free space",
          );
      }
    }

    // A cached resolve answer for this page (an earlier "not handled", or a
    // stale title) must not outlive the page that changes it.
    const { plugin, url } = result;
    evictResolveCache((cacheKey) => captureKeyFor(cacheKey, plugin.config) === url);

    return {
      matched: result.matched,
      ...(result.seriesTitle === null ? {} : { seriesTitle: result.seriesTitle }),
      queued: result.queued,
    };
  },
);
