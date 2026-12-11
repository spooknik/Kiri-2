/**
 * Capture mode — pages a person opened in their own browser, forwarded to Kiri
 * by the browser extension, and read by the plugin instead of the network.
 *
 * Some sites let people's browsers through but turn every automated client
 * away. For those, a plugin declares a `capture` block in `kiri-plugin.json`;
 * the SDK then serves `ctx.http.fetchText` on the declared hosts from the
 * captures Kiri hands over in `KIRI_CAPTURE_DIR`, and never sends a request
 * there. Nothing here drives a browser or gets past a challenge: the person
 * browsing is the only client that ever loads the protected pages.
 *
 * This module is pure (no network); the file-backed store is at the bottom.
 * `normalizeCaptureUrl` is mirrored in the web app, which never imports the
 * SDK — both run `test/fixtures/capture-normalize.json`, so keep them in step.
 */
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

import { PluginError, needsCapture } from "./errors.js";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export const CAPTURE_PAGE_KINDS = ["series", "chapter"] as const;
export type CapturePageKind = (typeof CAPTURE_PAGE_KINDS)[number];

export const CAPTURE_TRAILING_SLASH = ["add", "strip", "keep"] as const;
export type CaptureTrailingSlash = (typeof CAPTURE_TRAILING_SLASH)[number];

/** Limits enforced by {@link validateCaptureConfig}. */
export const CAPTURE_LIMITS = {
  /** Most `pages` rules. */
  maxPages: 10,
  /** Longest `pages[].pattern` / `normalize.stripTrailingSegment`. */
  maxPatternLength: 200,
  /** Most `hosts` / `fetchHosts` entries each. */
  maxHosts: 20,
  /** Largest `KIRI_CAPTURE_DIR/index.json`, in bytes. */
  maxIndexBytes: 1_048_576,
  /** Largest captured page file, in bytes. */
  maxPageBytes: 10_485_760,
} as const;

/** One `capture.pages` rule: a regex on the URL's path + query. */
export interface CapturePageRule {
  kind: CapturePageKind;
  /** JavaScript regex source, no flags, tested against `pathname + search`. */
  pattern: string;
}

/** `capture.normalize` — how a page URL becomes its capture key. */
export interface CaptureNormalizeOptions {
  /** Rewrite the hostname to this one (e.g. `mangago.me` → `www.mangago.me`). */
  canonicalHost?: string;
  /** Regex removed from the end of the path, e.g. `"pg-\\d+/?$"`. */
  stripTrailingSegment?: string;
  /** Default `"keep"`. */
  trailingSlash?: CaptureTrailingSlash;
  /** Drop the whole query string. Default false. */
  stripQuery?: boolean;
}

/** The `capture` block of `kiri-plugin.json`. */
export interface CaptureConfig {
  /** Exact hostnames whose pages come **only** from captures. */
  hosts: string[];
  /** Which pages the extension sends, and what they are. */
  pages: CapturePageRule[];
  normalize?: CaptureNormalizeOptions;
  /**
   * The only hosts `ctx.http` may reach over the network (`example.com` or
   * `*.example.com`). Captured HTML is attacker-influenced, so URLs taken from
   * it must not reach arbitrary hosts. Default: none.
   */
  fetchHosts?: string[];
}

/** One entry of `KIRI_CAPTURE_DIR/index.json`. */
export interface CaptureIndexEntry {
  /** Normalised page URL. */
  url: string;
  /** File name of the HTML inside the capture directory (no path separators). */
  file: string;
  /** ISO 8601. */
  capturedAt: string;
  kind: CapturePageKind;
}

export const CAPTURE_INDEX_FILE = "index.json";

/* -------------------------------------------------------------------------- */
/* Hosts                                                                      */
/* -------------------------------------------------------------------------- */

/** Lowercase LDH labels, at least two of them (`example.com`). */
const EXACT_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Same, but `_` is tolerated because real CDN hosts use it (`iweb_2.…`). */
const FETCH_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

/** The last label has a letter: rules out IPv4 literals (`127.0.0.1`, `*.0.0.1`). */
function hasAlphaTld(host: string): boolean {
  return /[a-z]/.test(host.slice(host.lastIndexOf(".") + 1));
}

/** A `fetchHosts` entry without its optional `*.`: like a capture host, `_` allowed. */
function isFetchHostname(value: string): boolean {
  return FETCH_HOSTNAME.test(value) && hasAlphaTld(value);
}

/** Lowercase, trim, drop one trailing dot. */
export function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

/**
 * A capture host: lowercase LDH labels, at least two, no port, no wildcard,
 * no `_` (the same rule the browser extension applies), and a last label with
 * a letter in it, so no IP literal.
 */
export function isExactHostname(value: string): boolean {
  return EXACT_HOSTNAME.test(value) && hasAlphaTld(value);
}

/**
 * Match a hostname against a host pattern, with the same rule as the
 * descriptor's `hosts`: `*.example.com` matches exactly one extra leftmost
 * label (`cdn.example.com`, not `example.com`, not `a.b.example.com`), and
 * anything else matches only itself. Case- and trailing-dot-insensitive.
 */
export function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const host = normalizeHostname(hostname);
  const target = normalizeHostname(pattern);
  if (host === "" || target === "") return false;
  if (!target.startsWith("*.")) return host === target;
  const suffix = target.slice(2);
  if (suffix === "" || !host.endsWith(`.${suffix}`)) return false;
  const label = host.slice(0, host.length - suffix.length - 1);
  return label !== "" && !label.includes(".");
}

/** Hostname of an http(s) URL, normalised; `null` for anything else. */
export function hostnameOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return normalizeHostname(parsed.hostname);
  } catch {
    return null;
  }
}

/** Is `url` on one of the capture hosts (exact match, case/trailing-dot-insensitive)? */
export function isCaptureHost(url: string, config: Pick<CaptureConfig, "hosts">): boolean {
  const host = hostnameOf(url);
  return host !== null && config.hosts.some((entry) => normalizeHostname(entry) === host);
}

/* -------------------------------------------------------------------------- */
/* Test-mode origins                                                          */
/* -------------------------------------------------------------------------- */

/** Env var naming extra loopback origins a capture plugin may reach in tests. */
export const TEST_FETCH_ORIGINS_ENV = "KIRI_TEST_FETCH_ORIGINS";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Parse `KIRI_TEST_FETCH_ORIGINS`: comma-separated origins such as
 * `http://127.0.0.1:53412`. Accepted **only if every entry** is an http(s)
 * origin on a loopback host (`localhost`, `127.0.0.1`, `[::1]`) with an
 * explicit port and nothing else (no path, query or credentials); otherwise
 * the whole value is ignored and `[]` returned. Kiri never sets this variable;
 * the SDK's test helpers do.
 */
export function parseTestFetchOrigins(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (value === "") continue;
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return [];
    }
    const bare = value.replace(/\/$/, "");
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !LOOPBACK_HOSTS.has(parsed.hostname) ||
      parsed.port === "" ||
      bare.toLowerCase() !== parsed.origin
    ) {
      return [];
    }
    if (!origins.includes(parsed.origin)) origins.push(parsed.origin);
  }
  return origins;
}

/** Origin (`scheme://host:port`) of an http(s) URL, else `null`. */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Patterns                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * True when a regex source contains a backreference (`\1`…`\9`, `\k<name>`).
 * Escapes are walked pairwise, so `\\1` (a literal backslash, then `1`) is
 * fine. Conservative: an octal-looking escape inside a class is refused too.
 */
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

/**
 * True when a quantified group contains a quantifier — `(x+)+`, `(.+)*`,
 * `(?:a*){2,}` — the classic catastrophic-backtracking shape. Conservative:
 * only `*`, `+` and `{n…}` count (`?` does not), escapes and character
 * classes are skipped, and nesting depth does not matter.
 */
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

/** Why a capture regex is unacceptable, or `null` when it is fine. */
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

/** Path + query of a URL, the string `pages[].pattern` is tested against. */
function pathAndQuery(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/** The kind of the first `pages` rule whose pattern matches `url`, else `null`. */
export function matchCapturePage(
  url: string,
  pages: readonly CapturePageRule[],
): CapturePageKind | null {
  const target = pathAndQuery(url);
  if (target === null) return null;
  for (const rule of pages) {
    if (new RegExp(rule.pattern).test(target)) return rule.kind;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Normalisation                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The capture key of a page URL. Shared contract between the SDK (lookup), the
 * Kiri server (ingest) and its conformance fixture. Always: lowercase the host
 * and drop a trailing dot, drop the fragment and any `user:pass@` (WHATWG
 * `URL` serialisation otherwise). Then, in order:
 * `canonicalHost`, `stripTrailingSegment` (on the path only; an emptied path
 * becomes `/`), `trailingSlash`, `stripQuery`.
 *
 * Returns `null` for anything that is not an absolute http(s) URL. Call it
 * only for URLs on capture hosts — `canonicalHost` is applied unconditionally.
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
  parsed.hostname = normalizeHostname(options.canonicalHost || parsed.hostname);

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

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

export type CaptureValidation =
  { ok: true; config: CaptureConfig } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a descriptor's `capture` block against its `hosts`. Returns the
 * block with hostnames lowercased and `fetchHosts` defaulted to `[]`, or every
 * problem found. Unknown keys are ignored.
 *
 * Rules: `hosts` are exact hostnames, each matched by the descriptor's
 * `hosts`; 1…10 `pages` rules of kind `series | chapter` whose `pattern`
 * compiles, is ≤ 200 characters and has no backreferences; `normalize` as in
 * {@link CaptureNormalizeOptions} (`canonicalHost` must be a capture host);
 * `fetchHosts` are `host` or `*.host`.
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
      const host = typeof raw === "string" ? normalizeHostname(raw) : "";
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
      if (!(CAPTURE_PAGE_KINDS as readonly unknown[]).includes(kind)) {
        errors.push(`capture.pages[${index}].kind must be "series" or "chapter"`);
      }
      const problem = patternProblem(rule["pattern"]);
      if (problem !== null) errors.push(`capture.pages[${index}].pattern ${problem}`);
      if (problem === null && (CAPTURE_PAGE_KINDS as readonly unknown[]).includes(kind)) {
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
        const host = typeof canonicalHost === "string" ? normalizeHostname(canonicalHost) : "";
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
        const host = typeof raw === "string" ? normalizeHostname(raw) : "";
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

/** {@link validateCaptureConfig}, throwing `INTERNAL` with every problem listed. */
export function parseCaptureConfig(
  value: unknown,
  descriptorHosts: readonly string[] = [],
): CaptureConfig {
  const result = validateCaptureConfig(value, descriptorHosts);
  if (result.ok) return result.config;
  throw new PluginError(
    "INTERNAL",
    `Invalid "capture" block in kiri-plugin.json: ${result.errors.join("; ")}`,
    { hint: "Fix the plugin's descriptor; see the capture mode section of docs/PLUGINS.md." },
  );
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

/** True for a bare file name: no separators, no `:`, no control characters, not `.`/`..`. */
function isBareFileName(file: string): boolean {
  return (
    file !== "" &&
    file !== "." &&
    file !== ".." &&
    file.length <= 255 &&
    !/[/\\:\x00-\x1f\x7f]/.test(file)
  );
}

/** Newer-or-equal `capturedAt`: as dates when both parse, else as strings. */
function isNewerOrSame(candidate: string, existing: string): boolean {
  const a = Date.parse(candidate);
  const b = Date.parse(existing);
  if (Number.isFinite(a) && Number.isFinite(b)) return a >= b;
  return candidate >= existing;
}

/**
 * Read a regular file of at most `maxBytes`. A symlink, directory or oversized
 * file is refused with `INTERNAL`; `null` when it does not exist.
 */
async function readRegularFile(
  file: string,
  maxBytes: number,
  label: string,
): Promise<string | null> {
  let info;
  try {
    info = await lstat(file);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw PluginError.from(cause, "IO");
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new PluginError("INTERNAL", `${label} is not a regular file`);
  }
  if (info.size > maxBytes) {
    throw new PluginError("INTERNAL", `${label} is larger than ${maxBytes} bytes`);
  }
  return readFile(file, "utf8");
}

/**
 * Read-only view of `KIRI_CAPTURE_DIR`: `index.json`
 * (`[{ url, file, capturedAt, kind }]`) plus one HTML file per page. Index
 * URLs are re-normalised on load, so a host that wrote raw URLs still works.
 * Entries that are not well-formed or not on a capture host are ignored; for
 * the same key the newest `capturedAt` wins. A missing directory or index
 * means "nothing captured". Only regular files are read (no symlinks), the
 * index up to 1 MB and each page up to 10 MB.
 */
export class CaptureStore {
  readonly config: CaptureConfig;
  readonly dir: string | undefined;
  #index: Promise<Map<string, CaptureIndexEntry>> | undefined;

  constructor(config: CaptureConfig, dir: string | undefined) {
    this.config = config;
    this.dir = dir;
  }

  /** Capture key of a page URL (`null` when not an http(s) URL). */
  keyOf(url: string): string | null {
    return normalizeCaptureUrl(url, this.config.normalize);
  }

  /**
   * HTML of a captured page. Throws `NEEDS_CAPTURE` (`details: { url, kind }`)
   * when it has not been captured, and `INTERNAL` when the URL cannot be a
   * capture at all (no `pages` rule matches it).
   */
  async read(url: string): Promise<string> {
    const key = this.keyOf(url);
    if (key === null) throw new PluginError("INTERNAL", `Not an http(s) URL: ${url}`);
    const kind =
      matchCapturePage(url, this.config.pages) ?? matchCapturePage(key, this.config.pages);
    if (kind === null) {
      throw new PluginError(
        "INTERNAL",
        `${url} is on a capture host but matches none of the plugin's capture.pages patterns, so it can never be captured`,
      );
    }
    const entry = (await this.#loadIndex()).get(key);
    if (!entry || this.dir === undefined) throw needsCapture({ url: key, kind });
    let html: string | null;
    try {
      html = await readRegularFile(
        path.join(this.dir, entry.file),
        CAPTURE_LIMITS.maxPageBytes,
        `The capture of ${key}`,
      );
    } catch (cause) {
      if (cause instanceof PluginError) throw cause;
      throw new PluginError("IO", `Cannot read the capture of ${key}: ${String(cause)}`, {
        cause,
      });
    }
    if (html === null) {
      throw new PluginError("IO", `The capture of ${key} is listed but its file is missing`);
    }
    return html;
  }

  /** Every usable index entry, keyed by normalised URL. */
  entries(): Promise<Map<string, CaptureIndexEntry>> {
    return this.#loadIndex();
  }

  #loadIndex(): Promise<Map<string, CaptureIndexEntry>> {
    this.#index ??= this.#readIndex();
    return this.#index;
  }

  async #readIndex(): Promise<Map<string, CaptureIndexEntry>> {
    const index = new Map<string, CaptureIndexEntry>();
    if (this.dir === undefined) return index;
    const text = await readRegularFile(
      path.join(this.dir, CAPTURE_INDEX_FILE),
      CAPTURE_LIMITS.maxIndexBytes,
      "KIRI_CAPTURE_DIR/index.json",
    );
    if (text === null) return index;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new PluginError("INTERNAL", "KIRI_CAPTURE_DIR/index.json is not valid JSON", {
        cause,
      });
    }
    if (!Array.isArray(raw)) {
      throw new PluginError("INTERNAL", "KIRI_CAPTURE_DIR/index.json must be a JSON array");
    }
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const { url, file, capturedAt, kind } = item;
      if (typeof url !== "string" || typeof file !== "string" || !isBareFileName(file)) continue;
      if (!(CAPTURE_PAGE_KINDS as readonly unknown[]).includes(kind)) continue;
      if (!isCaptureHost(url, this.config)) continue;
      const key = this.keyOf(url);
      if (key === null) continue;
      const entry: CaptureIndexEntry = {
        url: key,
        file,
        capturedAt: typeof capturedAt === "string" ? capturedAt : "",
        kind: kind as CapturePageKind,
      };
      const existing = index.get(key);
      if (!existing || isNewerOrSame(entry.capturedAt, existing.capturedAt)) index.set(key, entry);
    }
    return index;
  }
}
