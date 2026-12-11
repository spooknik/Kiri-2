/**
 * Capture mode, the pure half: the descriptor's `capture` block, URL
 * normalisation, page matching and the Cloudflare-challenge check.
 *
 * This is the host's **mirror** of `packages/source-sdk/src/capture.ts` (and
 * the challenge check mirrors `extension/capture.js`). It is re-declared here,
 * not imported, for the reason `process.ts` gives: the app never has the SDK in
 * its own module graph. Three copies of one rule drift unless something holds
 * them together, so the SDK, this module and the extension all run the shared
 * conformance fixture `packages/source-sdk/test/fixtures/capture-normalize.json`
 * (see `capture-url.test.ts`). Change one, change all three.
 *
 * No Node imports: `src/lib/contracts/plugins.ts` validates descriptors with
 * {@link validateCaptureConfig}, and contracts are shared with the client.
 */

export const CAPTURE_PAGE_KINDS = ["series", "chapter"] as const;
export type CapturePageKind = (typeof CAPTURE_PAGE_KINDS)[number];

export const CAPTURE_TRAILING_SLASH = ["add", "strip", "keep"] as const;
export type CaptureTrailingSlash = (typeof CAPTURE_TRAILING_SLASH)[number];

/** Same limits as the SDK's `CAPTURE_LIMITS`. */
export const CAPTURE_LIMITS = {
  maxPages: 10,
  maxPatternLength: 200,
  maxHosts: 20,
  /** Largest `KIRI_CAPTURE_DIR/index.json` the SDK reads, in bytes. */
  maxIndexBytes: 1_048_576,
  /** Largest captured page file the SDK reads, in bytes. */
  maxPageBytes: 10_485_760,
} as const;

export interface CapturePageRule {
  kind: CapturePageKind;
  pattern: string;
}

export interface CaptureNormalizeOptions {
  canonicalHost?: string;
  stripTrailingSegment?: string;
  trailingSlash?: CaptureTrailingSlash;
  stripQuery?: boolean;
}

/** The validated `capture` block, as stored in `Plugin.captureConfig`. */
export interface CaptureConfig {
  hosts: string[];
  pages: CapturePageRule[];
  normalize?: CaptureNormalizeOptions;
  fetchHosts: string[];
}

/* -------------------------------------------------------------------------- */
/* Hosts                                                                      */
/* -------------------------------------------------------------------------- */

const EXACT_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const FETCH_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

function hasAlphaTld(host: string): boolean {
  return /[a-z]/.test(host.slice(host.lastIndexOf(".") + 1));
}

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

/** A capture host: LDH labels, at least two, no wildcard/port/`_`, not an IP literal. */
export function isExactHostname(value: string): boolean {
  return EXACT_HOSTNAME.test(value) && hasAlphaTld(value);
}

function isFetchHostname(value: string): boolean {
  return FETCH_HOSTNAME.test(value) && hasAlphaTld(value);
}

/** Descriptor host matching (`*.x` = exactly one extra leftmost label). */
function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const host = normalizeHost(hostname);
  const target = normalizeHost(pattern);
  if (host === "" || target === "") return false;
  if (!target.startsWith("*.")) return host === target;
  const suffix = target.slice(2);
  if (suffix === "" || !host.endsWith(`.${suffix}`)) return false;
  const label = host.slice(0, host.length - suffix.length - 1);
  return label !== "" && !label.includes(".");
}

/** Hostname of an http(s) URL, normalised; `null` for anything else. */
export function captureHostnameOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return normalizeHost(parsed.hostname);
  } catch {
    return null;
  }
}

/** Is `url` on one of the config's capture hosts? */
export function isCaptureHost(url: string, config: Pick<CaptureConfig, "hosts">): boolean {
  const host = captureHostnameOf(url);
  return host !== null && config.hosts.some((entry) => normalizeHost(entry) === host);
}

/* -------------------------------------------------------------------------- */
/* Patterns                                                                   */
/* -------------------------------------------------------------------------- */

/** Mirror of the SDK's `hasBackreference`. */
export function hasBackreference(pattern: string): boolean {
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

/** Mirror of the SDK's `hasNestedQuantifier` (`*`, `+`, `{n…}` count; `?` does not). */
export function hasNestedQuantifier(pattern: string): boolean {
  const isQuantifierAt = (index: number): boolean => {
    const char = pattern[index];
    if (char === "*" || char === "+") return true;
    return char === "{" && /[0-9]/.test(pattern[index + 1] ?? "");
  };
  const stack: boolean[] = [];
  let quantifiedHere = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "[") {
      for (index += 1; index < pattern.length && pattern[index] !== "]"; index += 1) {
        if (pattern[index] === "\\") index += 1;
      }
      continue;
    }
    if (char === "(") {
      stack.push(quantifiedHere);
      quantifiedHere = false;
      continue;
    }
    if (char === ")") {
      const inner = quantifiedHere;
      quantifiedHere = stack.pop() ?? false;
      if (inner && isQuantifierAt(index + 1)) return true;
      if (inner) quantifiedHere = true;
      continue;
    }
    if (isQuantifierAt(index)) quantifiedHere = true;
  }
  return false;
}

function patternProblem(pattern: unknown): string | null {
  if (typeof pattern !== "string" || pattern === "") return "must be a non-empty string";
  if (pattern.length > CAPTURE_LIMITS.maxPatternLength) {
    return `must be at most ${CAPTURE_LIMITS.maxPatternLength} characters`;
  }
  if (hasBackreference(pattern)) return "must not use backreferences";
  if (hasNestedQuantifier(pattern)) return "must not nest quantifiers (e.g. (a+)+)";
  try {
    new RegExp(pattern);
  } catch (cause) {
    return `does not compile (${cause instanceof Error ? cause.message : String(cause)})`;
  }
  return null;
}

function pathAndQuery(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/** The kind of the first `pages` rule whose pattern matches the URL's path + query. */
export function matchCapturePage(
  url: string,
  pages: readonly CapturePageRule[],
): CapturePageKind | null {
  const target = pathAndQuery(url);
  if (target === null) return null;
  for (const rule of pages) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(rule.pattern);
    } catch {
      continue;
    }
    if (pattern.test(target)) return rule.kind;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Normalisation                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The capture key of a page URL — exactly the SDK's `normalizeCaptureUrl`.
 * Always: lowercase the host and drop a trailing dot, drop the fragment and
 * any `user:pass@`. Then `canonicalHost`, `stripTrailingSegment` (path only; an
 * emptied path becomes `/`), `trailingSlash`, `stripQuery`. `null` for
 * anything that is not an absolute http(s) URL.
 */
export function normalizeCaptureUrl(
  url: string,
  options: CaptureNormalizeOptions = {},
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  parsed.hash = "";
  parsed.username = "";
  parsed.password = "";
  parsed.hostname = normalizeHost(options.canonicalHost || parsed.hostname);

  let pathname = parsed.pathname;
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
  parsed.pathname = pathname;
  if (options.stripQuery === true) parsed.search = "";
  return parsed.href;
}

/**
 * The capture key of a URL **for this plugin**: `null` unless it is on one of
 * the capture hosts (`canonicalHost` must never rewrite some other site's URL).
 */
export function captureKeyFor(url: string, config: CaptureConfig): string | null {
  if (!isCaptureHost(url, config)) return null;
  return normalizeCaptureUrl(url, config.normalize);
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

export type CaptureValidation =
  { ok: true; config: CaptureConfig } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Mirror of the SDK's `validateCaptureConfig`: the same rules, the same
 * messages, the same normalised output (hosts lowercased, `fetchHosts`
 * defaulted to `[]`, unknown keys dropped).
 */
export function validateCaptureConfig(
  value: unknown,
  descriptorHosts: readonly string[] = [],
): CaptureValidation {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ["capture must be an object"] };

  const hosts: string[] = [];
  const rawHosts = value["hosts"];
  if (!Array.isArray(rawHosts) || rawHosts.length === 0) {
    errors.push("capture.hosts must be a non-empty array of hostnames");
  } else if (rawHosts.length > CAPTURE_LIMITS.maxHosts) {
    errors.push(`capture.hosts may list at most ${CAPTURE_LIMITS.maxHosts} hosts`);
  } else {
    for (const [index, raw] of rawHosts.entries()) {
      const host = typeof raw === "string" ? normalizeHost(raw) : "";
      if (!isExactHostname(host)) {
        errors.push(
          `capture.hosts[${index}] must be an exact hostname (no wildcard, port or path)`,
        );
        continue;
      }
      if (!descriptorHosts.some((pattern) => hostMatchesPattern(host, pattern))) {
        errors.push(`capture.hosts[${index}] "${host}" is not covered by the descriptor's hosts`);
        continue;
      }
      if (!hosts.includes(host)) hosts.push(host);
    }
  }

  const pages: CapturePageRule[] = [];
  const rawPages = value["pages"];
  if (!Array.isArray(rawPages) || rawPages.length === 0) {
    errors.push("capture.pages must be a non-empty array of { kind, pattern } rules");
  } else if (rawPages.length > CAPTURE_LIMITS.maxPages) {
    errors.push(`capture.pages may have at most ${CAPTURE_LIMITS.maxPages} rules`);
  } else {
    for (const [index, rule] of rawPages.entries()) {
      if (!isRecord(rule)) {
        errors.push(`capture.pages[${index}] must be an object`);
        continue;
      }
      const kind = rule["kind"];
      const kindOk = (CAPTURE_PAGE_KINDS as readonly unknown[]).includes(kind);
      if (!kindOk) errors.push(`capture.pages[${index}].kind must be "series" or "chapter"`);
      const problem = patternProblem(rule["pattern"]);
      if (problem !== null) errors.push(`capture.pages[${index}].pattern ${problem}`);
      if (problem === null && kindOk) {
        pages.push({ kind: kind as CapturePageKind, pattern: rule["pattern"] as string });
      }
    }
  }

  let normalize: CaptureNormalizeOptions | undefined;
  const rawNormalize = value["normalize"];
  if (rawNormalize !== undefined) {
    if (!isRecord(rawNormalize)) {
      errors.push("capture.normalize must be an object");
    } else {
      normalize = {};
      const canonicalHost = rawNormalize["canonicalHost"];
      if (canonicalHost !== undefined) {
        const host = typeof canonicalHost === "string" ? normalizeHost(canonicalHost) : "";
        if (!isExactHostname(host)) {
          errors.push("capture.normalize.canonicalHost must be an exact hostname");
        } else if (Array.isArray(rawHosts) && !hosts.includes(host)) {
          errors.push("capture.normalize.canonicalHost must be one of capture.hosts");
        } else {
          normalize.canonicalHost = host;
        }
      }
      const strip = rawNormalize["stripTrailingSegment"];
      if (strip !== undefined) {
        const problem = patternProblem(strip);
        if (problem !== null) errors.push(`capture.normalize.stripTrailingSegment ${problem}`);
        else normalize.stripTrailingSegment = strip as string;
      }
      const trailingSlash = rawNormalize["trailingSlash"];
      if (trailingSlash !== undefined) {
        if (!(CAPTURE_TRAILING_SLASH as readonly unknown[]).includes(trailingSlash)) {
          errors.push('capture.normalize.trailingSlash must be "add", "strip" or "keep"');
        } else {
          normalize.trailingSlash = trailingSlash as CaptureTrailingSlash;
        }
      }
      const stripQuery = rawNormalize["stripQuery"];
      if (stripQuery !== undefined) {
        if (typeof stripQuery !== "boolean") {
          errors.push("capture.normalize.stripQuery must be a boolean");
        } else {
          normalize.stripQuery = stripQuery;
        }
      }
    }
  }

  const fetchHosts: string[] = [];
  const rawFetchHosts = value["fetchHosts"];
  if (rawFetchHosts !== undefined) {
    if (!Array.isArray(rawFetchHosts)) {
      errors.push("capture.fetchHosts must be an array of hostnames");
    } else if (rawFetchHosts.length > CAPTURE_LIMITS.maxHosts) {
      errors.push(`capture.fetchHosts may list at most ${CAPTURE_LIMITS.maxHosts} hosts`);
    } else {
      for (const [index, raw] of rawFetchHosts.entries()) {
        const host = typeof raw === "string" ? normalizeHost(raw) : "";
        const base = host.startsWith("*.") ? host.slice(2) : host;
        if (!isFetchHostname(base)) {
          errors.push(
            `capture.fetchHosts[${index}] must be a hostname, optionally with a leading "*."`,
          );
          continue;
        }
        if (!fetchHosts.includes(host)) fetchHosts.push(host);
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    config: { hosts, pages, ...(normalize === undefined ? {} : { normalize }), fetchHosts },
  };
}

/**
 * Read `Plugin.captureConfig` back from the database. It was validated on the
 * way in, but it is JSON in a column: anything that no longer validates is
 * treated as "not a capture plugin" rather than trusted.
 */
export function readCaptureConfig(value: unknown): CaptureConfig | null {
  if (!isRecord(value)) return null;
  const hosts = Array.isArray(value["hosts"])
    ? value["hosts"].filter((host): host is string => typeof host === "string")
    : [];
  // Revalidate against its own hosts: the descriptor check already ran.
  const result = validateCaptureConfig(value, hosts);
  return result.ok ? result.config : null;
}

/* -------------------------------------------------------------------------- */
/* Challenge pages                                                            */
/* -------------------------------------------------------------------------- */

// Mirrors `looksLikeChallengePage` in extension/capture.js. Exact titles, not
// prefixes, so a series called "Just a Moment, Please!" is still accepted, and
// deliberately not `/cdn-cgi/challenge-platform/`: Cloudflare injects that
// script into ordinary pages too.
const CHALLENGE_TITLES = new Set([
  "just a moment...",
  "just a moment…",
  "attention required! | cloudflare",
]);
const CHALLENGE_TITLE_PREFIXES = ["checking your browser before accessing"];
const CHALLENGE_MARKERS = [
  "window._cf_chl_opt",
  'id="challenge-form"',
  'id="challenge-running"',
  'id="cf-challenge-running"',
  'class="cf-browser-verification',
  'id="cf-error-details"',
  'id="cf-wrapper"',
];

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
};

function decodeNumericEntity(raw: string, radix: number, fallback: string): string {
  const code = parseInt(raw, radix);
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return fallback;
  return String.fromCodePoint(code || 32);
}

function decodeTitle(raw: string): string {
  return raw
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower.startsWith("#x")) return decodeNumericEntity(lower.slice(2), 16, match);
      if (lower.startsWith("#")) return decodeNumericEntity(lower.slice(1), 10, match);
      return ENTITIES[lower] ?? match;
    })
    .replace(/\s+/g, " ");
}

/** The document's `<title>` text (the first one), decoded; `""` when there is none. */
export function htmlTitle(html: string): string {
  const match = /<title\b[^>]*>([\s\S]{0,1000}?)<\/title\s*>/i.exec(html.slice(0, 200_000));
  return match?.[1] === undefined ? "" : decodeTitle(match[1]).trim();
}

/**
 * True for a Cloudflare challenge, block or error page. Storing one would
 * replace a good capture with a useless page, so the ingest route refuses it.
 */
export function looksLikeChallengeHtml(html: string): boolean {
  const title = htmlTitle(html).toLowerCase();
  if (CHALLENGE_TITLES.has(title)) return true;
  if (CHALLENGE_TITLE_PREFIXES.some((prefix) => title.startsWith(prefix))) return true;
  return CHALLENGE_MARKERS.some((marker) => html.includes(marker));
}
