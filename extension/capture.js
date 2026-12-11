// Plain ESM module, no `chrome.*` dependency — shared by the background
// service worker and the popup, and importable by a plain Node test runner
// the same way cookies.js is.
//
// Capture mode (docs/CAPTURE-MODE.md §12): for sites that turn away every
// automated client, the extension copies the series/chapter pages the user
// opens in their own browser and sends them to Kiri. It never browses on its
// own. This module holds the pure parts: the host-list shape, which origins to
// ask for, which URLs count as capture pages, and the Cloudflare-challenge
// check.

/** URLs longer than this are never captured (the server rejects them too). */
export const MAX_CAPTURE_URL_LENGTH = 2048;
/**
 * Pages larger than this (UTF-8 bytes) are never sent. A UTF-8 byte count is
 * always ≥ the string length, so this also keeps the HTML under a 5 MB
 * character limit on the server.
 */
export const MAX_CAPTURE_HTML_BYTES = 5_000_000;
// Same limits the SDK validates descriptors with (packages/source-sdk/src/capture.ts).
const MAX_PATTERN_LENGTH = 200;
const MAX_PAGE_RULES = 10;
const PAGE_KINDS = new Set(["series", "chapter"]);
const TRAILING_SLASH_MODES = new Set(["add", "strip", "keep"]);

const VALID_HOSTNAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidHostname(host) {
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase();
  return normalized.length <= 253 && VALID_HOSTNAME.test(normalized);
}

/**
 * True when a regex source contains a backreference (`\1`…`\9`, `\k<name>`).
 * Mirrors the SDK's `hasBackreference`: escapes are walked pairwise, so `\\1`
 * (a literal backslash, then `1`) is fine.
 */
export function hasBackreference(pattern) {
  for (let index = 0; index < pattern.length; index += 1) {
    if (pattern[index] !== "\\") continue;
    const next = pattern[index + 1];
    if (next === undefined) return false;
    if (next >= "1" && next <= "9") return true;
    if (next === "k" && pattern[index + 2] === "<") return true;
    index += 1;
  }
  return false;
}

/** A pattern string the extension will use: short, compiles, no backreferences. */
function isUsablePattern(pattern) {
  if (typeof pattern !== "string" || pattern === "" || pattern.length > MAX_PATTERN_LENGTH) {
    return false;
  }
  if (hasBackreference(pattern)) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  return true;
}

/** `capture.normalize`, keeping only well-formed options (unknown ones dropped). */
function normalizeNormalizeOptions(raw) {
  const options = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return options;
  if (isValidHostname(raw.canonicalHost)) {
    options.canonicalHost = raw.canonicalHost.trim().toLowerCase();
  }
  if (isUsablePattern(raw.stripTrailingSegment)) {
    options.stripTrailingSegment = raw.stripTrailingSegment;
  }
  if (TRAILING_SLASH_MODES.has(raw.trailingSlash)) options.trailingSlash = raw.trailingSlash;
  if (typeof raw.stripQuery === "boolean") options.stripQuery = raw.stripQuery;
  return options;
}

function normalizeCaptureConfig(capture) {
  if (!capture || typeof capture !== "object" || !Array.isArray(capture.pages)) return null;
  const pages = capture.pages
    .slice(0, MAX_PAGE_RULES)
    .filter((page) => page && PAGE_KINDS.has(page.kind) && isUsablePattern(page.pattern))
    .map((page) => ({ kind: page.kind, pattern: page.pattern }));
  if (pages.length === 0) return null;
  return { pages, normalize: normalizeNormalizeOptions(capture.normalize) };
}

/**
 * One entry of `GET /api/plugins/hosts`, cleaned up. Servers from before
 * capture mode send `{ host, pluginId, pluginName }` only — those are cookie
 * hosts (`cookie: true, capture: null`), so the extension keeps working
 * against them. Returns null for an entry with no valid hostname, or one
 * that wants neither cookies nor (usable) pages.
 */
export function normalizeHostEntry(entry) {
  if (!entry || typeof entry !== "object" || !isValidHostname(entry.host)) return null;
  const host = entry.host.trim().toLowerCase();
  const cookie = typeof entry.cookie === "boolean" ? entry.cookie : true;
  const capture = normalizeCaptureConfig(entry.capture);
  if (!cookie && !capture) return null;
  return {
    host,
    pluginId: typeof entry.pluginId === "string" ? entry.pluginId : "",
    pluginName: typeof entry.pluginName === "string" && entry.pluginName ? entry.pluginName : host,
    cookie,
    capture,
  };
}

/** Normalizes a whole host list (server response or cached copy), first entry per host wins. */
export function normalizeHostList(rawHosts) {
  if (!Array.isArray(rawHosts)) return [];
  const seen = new Set();
  const hosts = [];
  for (const raw of rawHosts) {
    const entry = normalizeHostEntry(raw);
    if (!entry || seen.has(entry.host)) continue;
    seen.add(entry.host);
    hosts.push(entry);
  }
  return hosts;
}

/** Origins a cookie host is granted with (unchanged from the Cookie Bridge: host + subdomains, any scheme). */
export function cookieOrigins(host) {
  return [`*://${host}/*`, `*://*.${host}/*`];
}

/** Origins capture needs: exactly this host, https only — no subdomain wildcard, no http. */
export function captureOrigins(host) {
  return [`https://${host}/*`];
}

/**
 * What the Grant button asks for. A cookie host keeps its existing grant
 * shape (which also covers `https://<host>/*`, so capture works on it too); a
 * capture-only host gets the narrow origin.
 */
export function originsForEntry(entry) {
  return entry.cookie ? cookieOrigins(entry.host) : captureOrigins(entry.host);
}

function parseCaptureUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length > MAX_CAPTURE_URL_LENGTH) return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return null;
  return url;
}

/** The capture entry whose host is exactly this https URL's hostname, or null. */
export function captureEntryForUrl(rawUrl, hosts) {
  const url = parseCaptureUrl(rawUrl);
  if (!url || !Array.isArray(hosts)) return null;
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  return hosts.find((entry) => entry?.capture && entry.host === hostname) ?? null;
}

/**
 * `"series"` / `"chapter"` when this URL is on the entry's host (https,
 * exact hostname) and its path + query matches one of the plugin's page
 * patterns; null otherwise. A pattern that doesn't compile is skipped.
 */
export function matchCapturePage(entry, rawUrl) {
  if (!entry?.capture) return null;
  const url = parseCaptureUrl(rawUrl);
  if (!url || url.hostname.toLowerCase().replace(/\.$/, "") !== entry.host) return null;
  const target = `${url.pathname}${url.search}`;
  for (const page of entry.capture.pages) {
    let pattern;
    try {
      pattern = new RegExp(page.pattern);
    } catch {
      continue;
    }
    if (pattern.test(target)) return page.kind;
  }
  return null;
}

/**
 * The capture key of a page URL — a mirror of the SDK's `normalizeCaptureUrl`
 * (packages/source-sdk/src/capture.ts); both pass
 * packages/source-sdk/test/fixtures/capture-normalize.json, so keep them in
 * step. Always: lowercase host, drop the fragment and any `user:pass@`. Then,
 * in order: `canonicalHost`, `stripTrailingSegment` (path only; an emptied
 * path becomes `/`), `trailingSlash`, `stripQuery`. Null for anything that is
 * not an absolute http(s) URL.
 */
export function normalizeCaptureUrl(rawUrl, options = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  url.hash = "";
  url.username = "";
  url.password = "";
  url.hostname = (options.canonicalHost ? options.canonicalHost.trim() : url.hostname)
    .toLowerCase()
    .replace(/\.$/, "");

  let pathname = url.pathname;
  if (options.stripTrailingSegment) {
    pathname = pathname.replace(new RegExp(options.stripTrailingSegment), "");
    if (pathname === "") pathname = "/";
  }
  const trailingSlash = options.trailingSlash ?? "keep";
  if (trailingSlash === "add" && !pathname.endsWith("/")) pathname = `${pathname}/`;
  if (trailingSlash === "strip") {
    pathname = pathname.replace(/\/+$/, "");
    if (pathname === "") pathname = "/";
  }
  url.pathname = pathname;
  if (options.stripQuery === true) url.search = "";
  return url.href;
}

/**
 * The key page sends are deduplicated by: the URL as the server will store it
 * (the plugin's `capture.normalize` applied), so e.g. the pg-1…pg-30 pages of
 * one chapter count as one page. The raw URL is still what gets sent.
 */
export function captureDedupeKey(rawUrl, normalize) {
  const normalized = normalizeCaptureUrl(rawUrl, normalize ?? {});
  if (normalized) return normalized;
  const hashAt = rawUrl.indexOf("#");
  return hashAt === -1 ? rawUrl : rawUrl.slice(0, hashAt);
}

// Exact titles of Cloudflare's interstitials. Exact, not a prefix: a series
// called "Just a Moment, Please!" must still be sent.
const CHALLENGE_TITLES = new Set([
  "just a moment...",
  "just a moment\u2026",
  "attention required! | cloudflare",
]);
const CHALLENGE_TITLE_PREFIXES = ["checking your browser before accessing"];
// Markers only Cloudflare's own interstitial, block (e.g. 1020) and error
// pages carry. Deliberately *not* `/cdn-cgi/challenge-platform/`: Cloudflare
// injects that script into ordinary pages too (JavaScript detections), so it
// would skip real captures.
const CHALLENGE_MARKERS = [
  "window._cf_chl_opt",
  'id="challenge-form"',
  'id="challenge-running"',
  'id="cf-challenge-running"',
  'class="cf-browser-verification',
  'id="cf-error-details"',
  'id="cf-wrapper"',
];

/**
 * True for a Cloudflare challenge, block or error page — sending one would
 * replace a good capture with a useless page. Small and conservative: the
 * page's own exact title, or a marker only those pages carry.
 */
export function looksLikeChallengePage({ title, html }) {
  const normalizedTitle = typeof title === "string" ? title.trim().toLowerCase() : "";
  if (CHALLENGE_TITLES.has(normalizedTitle)) return true;
  if (CHALLENGE_TITLE_PREFIXES.some((prefix) => normalizedTitle.startsWith(prefix))) return true;
  if (typeof html !== "string") return false;
  return CHALLENGE_MARKERS.some((marker) => html.includes(marker));
}

/**
 * Trims the "recently sent" log kept in chrome.storage.session: drops entries
 * older than `maxAgeMs`, then the oldest beyond `maxEntries`. Returns a new
 * object; `log` is `{ [url]: { at, hash, ok } }`.
 */
export function pruneSentLog(log, now, { maxAgeMs, maxEntries }) {
  const fresh = Object.entries(log && typeof log === "object" ? log : {}).filter(
    ([, entry]) => entry && typeof entry.at === "number" && now - entry.at < maxAgeMs,
  );
  fresh.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(fresh.slice(0, maxEntries));
}

/**
 * True when two URLs refer to the same captured page under `normalize`
 * (e.g. a site redirecting `mangago.me` → `www.mangago.me` or adding `/pg-1/`).
 */
export function sameCapturePage(urlA, urlB, normalize) {
  const a = normalizeCaptureUrl(urlA, normalize ?? {});
  const b = normalizeCaptureUrl(urlB, normalize ?? {});
  return Boolean(a && b && a === b);
}

/**
 * Filters and normalizes chapter entries returned by
 * `GET /api/plugins/captures/pending`: keeps only `https://` chapter URLs
 * belonging to the same capture plugin, deduplicated by capture key, optionally
 * capped to `limit` items.
 */
export function filterBatchChapters(rawChapters, entry, hosts, { limit = 0 } = {}) {
  if (!Array.isArray(rawChapters) || !entry?.capture || !Array.isArray(hosts)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of rawChapters) {
    if (!raw || typeof raw !== "object" || typeof raw.url !== "string") continue;
    const targetEntry = captureEntryForUrl(raw.url, hosts);
    if (!targetEntry || targetEntry.pluginId !== entry.pluginId) continue;
    if (matchCapturePage(targetEntry, raw.url) !== "chapter") continue;
    const key = captureDedupeKey(raw.url, targetEntry.capture.normalize);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      chapterId: typeof raw.chapterId === "string" ? raw.chapterId : key,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "Chapter",
      number: typeof raw.number === "number" && Number.isFinite(raw.number) ? raw.number : null,
      url: raw.url,
      host: targetEntry.host,
    });
    if (limit > 0 && out.length >= limit) break;
  }
  return out;
}

/** Randomized human-paced pause (3.5–6.5 s) between batch chapter navigations. */
export function nextBatchDelayMs(random = Math.random) {
  const clamped = Math.min(1, Math.max(0, Number(random()) || 0));
  return 3500 + Math.floor(clamped * 3000);
}
