/**
 * `HttpClient` — the polite HTTP layer every plugin shares.
 *
 * Generalised from the V1 rippers, which each re-implemented retry/backoff by
 * hand. It adds a token bucket, `Retry-After` handling, per-request timeouts,
 * cookie/User-Agent injection and a *detection-only* Cloudflare check.
 *
 * Neutral by policy: there is no TLS-fingerprint spoofing, no stealth patching
 * and no challenge solving here. A site that needs those must be handled by a
 * plugin that vendors its own tooling (see `docs/PLUGINS.md`).
 *
 * Capture mode (`capture` option): pages on capture hosts are read from the
 * captures in `KIRI_CAPTURE_DIR` and never requested; every other request must
 * go to a `fetchHosts` host. See `capture.ts`.
 */
import { Buffer } from "node:buffer";

import {
  CaptureStore,
  hostMatchesPattern,
  hostnameOf,
  isCaptureHost,
  originOf,
  parseTestFetchOrigins,
  TEST_FETCH_ORIGINS_ENV,
  type CaptureConfig,
} from "./capture.js";
import { isPluginError, PluginError } from "./errors.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** `BodyInit`/`RequestRedirect` are DOM-only names; derive them from `RequestInit`. */
type RequestBody = NonNullable<RequestInit["body"]>;
type RedirectMode = NonNullable<RequestInit["redirect"]>;

export interface HttpClientOptions {
  /** Retries *after* the first attempt. Default 3. */
  retries?: number;
  /** Per-request timeout in ms. Default 30 000. */
  timeoutMs?: number;
  /** Fixed delay before every attempt (politeness). Default 0. */
  delayMs?: number;
  /** Random extra delay, 0…jitterMs, before every attempt. Default 250. */
  jitterMs?: number;
  /** Exponential backoff base: attempt n waits `backoffMs * 2^(n-1)` + jitter. */
  backoffMs?: number;
  /** Upper bound for a single backoff sleep. Default 30 000. */
  maxBackoffMs?: number;
  /** Token bucket rate. 0 / Infinity disables the limit. Default 5. */
  requestsPerSecond?: number;
  /** Bucket size; defaults to `ceil(requestsPerSecond)` (min 1). */
  burst?: number;
  /** Longest `Retry-After` the client will honour before giving up. Default 60 000. */
  maxRetryAfterMs?: number;
  userAgent?: string;
  /** Raw `Cookie:` header value. Falls back to `KIRI_COOKIE`. */
  cookie?: string;
  /**
   * Optional allowlist of host patterns (e.g. `["example.com", "*.example.com"]`)
   * permitted to receive the client-level `cookie` automatically. Prevents
   * session/Cloudflare cookies from leaking to third-party image CDNs or
   * cross-origin redirects. When omitted, `cookie` is sent on every request.
   */
  cookieHosts?: readonly string[];
  /** Extra default headers merged into every request. */
  headers?: Record<string, string>;
  acceptLanguage?: string;
  /** Parent signal: aborting it makes every in-flight call throw `CANCELLED`. */
  signal?: AbortSignal;
  /** Injectable for tests. Defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /** Called before each retry sleep — useful for `log`/`progress` events. */
  onRetry?: (info: RetryInfo) => void;
  /** Environment used for cookie/User-Agent fallback. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Capture mode: the validated `capture` block of the descriptor. Pages on
   * its `hosts` are served by `fetchText`/`fetchJson` from `captureDir` and
   * never requested; any other request must target a `fetchHosts` host (or
   * one of `testFetchOrigins`), else it throws `INTERNAL` before touching the
   * network. `definePlugin` sets this from `kiri-plugin.json`.
   */
  capture?: CaptureConfig;
  /** Directory of captured pages. Falls back to `KIRI_CAPTURE_DIR`. */
  captureDir?: string;
  /**
   * Test only: loopback origins (`http://127.0.0.1:53412`) reachable in
   * capture mode on top of `capture.fetchHosts`, matched on scheme + host +
   * port. Falls back to `KIRI_TEST_FETCH_ORIGINS`; anything that is not a
   * loopback origin with an explicit port voids the whole list.
   */
  testFetchOrigins?: readonly string[];
}

export interface RetryInfo {
  url: string;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  status?: number;
  reason: string;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: RequestBody;
  /** Sent as the `Referer` header (many CDNs require it for images). */
  referer?: string;
  /** Per-call override of the client default. */
  timeoutMs?: number;
  retries?: number;
  cookie?: string;
  accept?: string;
  redirect?: RedirectMode;
  /** Extra abort source for this call only. */
  signal?: AbortSignal;
}

export interface FetchBufferResult {
  buffer: Buffer;
  contentType: string;
  /** URL after redirects — worth storing in the manifest. */
  finalUrl: string;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const DEFAULT_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
const DEFAULT_ACCEPT_LANGUAGE = "en-US,en;q=0.9";
const IMAGE_ACCEPT = "image/avif,image/webp,image/apng,image/*,*/*;q=0.8";

/** Statuses worth another attempt (V1's list). */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
/** How much of an error body is read for the Cloudflare heuristic. */
const CHALLENGE_BODY_PEEK = 8192;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new PluginError("CANCELLED", "Cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new PluginError("CANCELLED", "Cancelled"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function randomInt(maxInclusive: number): number {
  if (maxInclusive <= 0) return 0;
  return Math.floor(Math.random() * (maxInclusive + 1));
}

/**
 * Cloudflare/WAF interstitial detection. **Detection only** — the SDK never
 * tries to solve or bypass a challenge; it tells the host to ask the user for
 * a `cf_clearance` cookie (see `NEEDS_CREDENTIAL`).
 */
export function looksLikeChallenge(headers: Headers, body: string): boolean {
  if (headers.get("cf-mitigated")) return true;
  const lower = body.toLowerCase();
  if (
    lower.includes("<title>just a moment") ||
    lower.includes("just a moment...") ||
    lower.includes("attention required! | cloudflare") ||
    lower.includes("cf-browser-verification") ||
    lower.includes("/cdn-cgi/challenge-platform") ||
    lower.includes("checking your browser before accessing")
  ) {
    return true;
  }
  const server = headers.get("server")?.toLowerCase() ?? "";
  return server.includes("cloudflare") && lower.includes("enable javascript and cookies");
}

/** Merge a parent signal with a per-request one and a timeout. */
function combineSignals(signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  const anyOf = (AbortSignal as unknown as { any?: (list: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyOf === "function") return anyOf(present);
  const controller = new AbortController();
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

export class HttpClient {
  readonly retries: number;
  readonly timeoutMs: number;
  readonly delayMs: number;
  readonly jitterMs: number;
  readonly backoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxRetryAfterMs: number;
  readonly requestsPerSecond: number;
  readonly userAgent: string;
  readonly cookie: string | undefined;
  readonly cookieHosts: readonly string[] | undefined;
  readonly defaultHeaders: Record<string, string>;
  /** The capture block in force, if this plugin uses capture mode. */
  readonly capture: CaptureConfig | undefined;

  readonly #signal: AbortSignal | undefined;
  readonly #captureStore: CaptureStore | undefined;
  readonly #testFetchOrigins: readonly string[];
  readonly #fetch: FetchLike;
  readonly #onRetry: ((info: RetryInfo) => void) | undefined;
  readonly #burst: number;
  #tokens: number;
  #lastRefill: number;
  #bucketQueue: Promise<void> = Promise.resolve();

  constructor(options: HttpClientOptions = {}) {
    const env = options.env ?? process.env;
    this.retries = Math.max(0, options.retries ?? 3);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.delayMs = Math.max(0, options.delayMs ?? 0);
    this.jitterMs = Math.max(0, options.jitterMs ?? 250);
    this.backoffMs = Math.max(1, options.backoffMs ?? 500);
    this.maxBackoffMs = Math.max(this.backoffMs, options.maxBackoffMs ?? 30_000);
    this.maxRetryAfterMs = Math.max(0, options.maxRetryAfterMs ?? 60_000);
    this.requestsPerSecond = Math.max(0, options.requestsPerSecond ?? 5);
    this.userAgent = options.userAgent ?? env["KIRI_USER_AGENT"] ?? DEFAULT_USER_AGENT;
    this.cookie = options.cookie ?? env["KIRI_COOKIE"] ?? undefined;
    this.cookieHosts = options.cookieHosts ? [...options.cookieHosts] : undefined;
    this.defaultHeaders = {
      Accept: DEFAULT_ACCEPT,
      "Accept-Language": options.acceptLanguage ?? DEFAULT_ACCEPT_LANGUAGE,
      ...(options.headers ?? {}),
    };
    this.#signal = options.signal;
    this.#fetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.#onRetry = options.onRetry;
    this.#burst = Math.max(1, Math.ceil(options.burst ?? this.requestsPerSecond ?? 1));
    this.#tokens = this.#burst;
    this.#lastRefill = Date.now();
    this.capture = options.capture;
    this.#captureStore = options.capture
      ? new CaptureStore(
          options.capture,
          options.captureDir ?? env["KIRI_CAPTURE_DIR"] ?? undefined,
        )
      : undefined;
    this.#testFetchOrigins = parseTestFetchOrigins(
      options.testFetchOrigins !== undefined
        ? options.testFetchOrigins.join(",")
        : env[TEST_FETCH_ORIGINS_ENV],
    );
  }

  /** A copy with some options changed (per-site rate limits, extra headers). */
  withOptions(overrides: HttpClientOptions): HttpClient {
    return new HttpClient({
      retries: this.retries,
      timeoutMs: this.timeoutMs,
      delayMs: this.delayMs,
      jitterMs: this.jitterMs,
      backoffMs: this.backoffMs,
      maxBackoffMs: this.maxBackoffMs,
      maxRetryAfterMs: this.maxRetryAfterMs,
      requestsPerSecond: this.requestsPerSecond,
      userAgent: this.userAgent,
      ...(this.cookie === undefined ? {} : { cookie: this.cookie }),
      ...(this.cookieHosts === undefined ? {} : { cookieHosts: this.cookieHosts }),
      headers: this.defaultHeaders,
      ...(this.#signal === undefined ? {} : { signal: this.#signal }),
      fetchImpl: this.#fetch,
      ...(this.#onRetry === undefined ? {} : { onRetry: this.#onRetry }),
      ...(this.capture === undefined ? {} : { capture: this.capture }),
      ...(this.#captureStore?.dir === undefined ? {} : { captureDir: this.#captureStore.dir }),
      testFetchOrigins: this.#testFetchOrigins,
      ...overrides,
    });
  }

  /** True when `url` is on a capture host, i.e. only ever read from captures. */
  isCaptureUrl(url: string): boolean {
    return this.capture !== undefined && isCaptureHost(url, this.capture);
  }

  /**
   * Text of a page. On a capture host it comes from the capture store
   * (`NEEDS_CAPTURE` when the page has not been captured); no request is made.
   */
  async fetchText(url: string, options: RequestOptions = {}): Promise<string> {
    if (this.#captureStore && this.isCaptureUrl(url)) {
      this.#throwIfCancelled(combineSignals([this.#signal, options.signal]));
      const method = (options.method ?? "GET").toUpperCase();
      if (method !== "GET" || options.body !== undefined) {
        throw new PluginError(
          "INTERNAL",
          `${method} ${url}: capture hosts only serve captured pages (GET without a body)`,
        );
      }
      return this.#captureStore.read(url);
    }
    const response = await this.fetchWithRetry(url, options);
    try {
      return await response.text();
    } catch (cause) {
      throw PluginError.from(cause, "NETWORK");
    }
  }

  async fetchJson<T = unknown>(url: string, options: RequestOptions = {}): Promise<T> {
    const text = await this.fetchText(url, {
      ...options,
      headers: { Accept: "application/json", ...(options.headers ?? {}) },
    });
    try {
      return JSON.parse(text) as T;
    } catch (cause) {
      throw new PluginError("PARSE", `Invalid JSON response for ${url}`, { cause });
    }
  }

  async fetchBuffer(url: string, options: RequestOptions = {}): Promise<FetchBufferResult> {
    const response = await this.fetchWithRetry(url, {
      ...options,
      headers: { Accept: IMAGE_ACCEPT, ...(options.headers ?? {}) },
    });
    let buffer: Buffer;
    try {
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (cause) {
      throw PluginError.from(cause, "NETWORK");
    }
    return {
      buffer,
      contentType: response.headers.get("content-type") ?? "",
      finalUrl: response.url || url,
    };
  }

  /**
   * The one place that talks to the network. Returns an `ok` `Response` whose
   * body has not been consumed; every failure path throws a `PluginError`.
   */
  async fetchWithRetry(url: string, options: RequestOptions = {}): Promise<Response> {
    this.#assertNetworkAllowed(url);
    const maxAttempts = Math.max(0, options.retries ?? this.retries) + 1;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    let lastError: PluginError | undefined;

    const cancelSignal = combineSignals([this.#signal, options.signal]);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      this.#throwIfCancelled(cancelSignal);
      await this.#takeToken(cancelSignal);
      await sleep(this.delayMs + randomInt(this.jitterMs), cancelSignal);
      this.#throwIfCancelled(cancelSignal);

      const timeoutSignal =
        Number.isFinite(timeoutMs) && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
      const signal = combineSignals([this.#signal, options.signal, timeoutSignal]);

      const headers: Record<string, string> = {
        ...this.defaultHeaders,
        "User-Agent": this.userAgent,
      };
      if (options.accept) headers["Accept"] = options.accept;
      const cookie =
        options.cookie !== undefined
          ? options.cookie
          : this.cookie && this.#canSendCookieTo(url)
            ? this.cookie
            : undefined;
      if (cookie) headers["Cookie"] = cookie;
      if (options.referer) headers["Referer"] = options.referer;
      Object.assign(headers, options.headers ?? {});

      const redirectMode = options.redirect ?? "follow";
      // Follow redirects by hand when a cookie must not leak to another host,
      // or when capture mode must vet every hop against its allow-list.
      const guardRedirects =
        redirectMode === "follow" &&
        ((Boolean(headers["Cookie"]) &&
          this.cookieHosts !== undefined &&
          options.cookie === undefined) ||
          this.capture !== undefined);

      const init: RequestInit = {
        method: options.method ?? "GET",
        headers,
        redirect: guardRedirects ? "manual" : redirectMode,
      };
      if (options.body !== undefined) init.body = options.body;
      if (signal) init.signal = signal;

      let response: Response;
      try {
        response = guardRedirects
          ? await this.#fetchWithScopedRedirects(url, init)
          : await this.#fetch(url, init);
      } catch (cause) {
        this.#throwIfCancelled(cancelSignal);
        // A refused redirect hop or a bad Location is final, not a blip to retry.
        if (isPluginError(cause) && !cause.retryable) throw cause;
        const timedOut = timeoutSignal?.aborted === true;
        lastError = timedOut
          ? new PluginError("NETWORK", `Request timed out after ${timeoutMs} ms: ${url}`, {
              retryable: true,
              cause,
            })
          : PluginError.from(cause, "NETWORK");
        if (attempt === maxAttempts) throw lastError;
        await this.#backoff(attempt, url, lastError.message, cancelSignal);
        continue;
      }

      if (response.ok) return response;

      const status = response.status;

      if (status === 404 || status === 410) {
        await discardBody(response);
        throw new PluginError("NOT_FOUND", `HTTP ${status} for ${url}`, { retryable: false });
      }

      if (status === 401) {
        await discardBody(response);
        throw new PluginError("NEEDS_CREDENTIAL", `HTTP 401 for ${url}`, {
          hint: "The site needs a signed-in session: capture a Cookie header and User-Agent for it.",
        });
      }

      if (status === 403 || status === 503) {
        const body = await peekBody(response);
        if (looksLikeChallenge(response.headers, body)) {
          throw new PluginError(
            "NEEDS_CREDENTIAL",
            `The site answered ${status} with a bot challenge for ${url}`,
            {
              hint: "Open the site in a browser, then paste its Cookie header (cf_clearance) and the exact User-Agent into Kiri, or use the Kiri Cookie Bridge extension.",
            },
          );
        }
        if (status === 403) {
          throw new PluginError("BLOCKED", `HTTP 403 for ${url}`, { retryable: false });
        }
        lastError = new PluginError("NETWORK", `HTTP 503 for ${url}`, { retryable: true });
      } else if (status === 429) {
        lastError = new PluginError("RATE_LIMITED", `HTTP 429 for ${url}`, { retryable: true });
      } else if (RETRYABLE_STATUS.has(status)) {
        lastError = new PluginError("NETWORK", `HTTP ${status} for ${url}`, { retryable: true });
      } else {
        await discardBody(response);
        throw new PluginError("NETWORK", `HTTP ${status} for ${url}`, { retryable: false });
      }

      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      if (status !== 403 && status !== 503) await discardBody(response);

      if (attempt === maxAttempts) throw lastError;
      if (retryAfterMs !== null && retryAfterMs > this.maxRetryAfterMs) throw lastError;

      const delay =
        retryAfterMs ?? Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (attempt - 1));
      this.#onRetry?.({
        url,
        attempt,
        maxAttempts,
        delayMs: delay,
        status,
        reason: lastError.message,
      });
      await sleep(delay + randomInt(this.jitterMs), cancelSignal);
    }

    throw lastError ?? new PluginError("NETWORK", `Request failed: ${url}`);
  }

  /**
   * Capture mode's network allow-list: never a capture host, only
   * `fetchHosts` (+ test-only loopback origins). A no-op without capture mode.
   */
  #assertNetworkAllowed(url: string): void {
    if (!this.capture) return;
    const host = hostnameOf(url);
    if (host === null) {
      throw new PluginError("INTERNAL", `Capture mode only fetches http(s) URLs, not ${url}`);
    }
    if (isCaptureHost(url, this.capture)) {
      throw new PluginError(
        "INTERNAL",
        `${host} is a capture host: its pages are only read from captures (fetchText), never fetched — refused ${url}`,
      );
    }
    const origin = originOf(url);
    if (origin !== null && this.#testFetchOrigins.includes(origin)) return;
    if (!(this.capture.fetchHosts ?? []).some((pattern) => hostMatchesPattern(host, pattern))) {
      throw new PluginError(
        "INTERNAL",
        `${host} is not in the plugin's capture.fetchHosts — refused ${url}`,
        { hint: "If the plugin really needs this host, add it to capture.fetchHosts." },
      );
    }
  }

  #throwIfCancelled(signal: AbortSignal | undefined = this.#signal): void {
    if (signal?.aborted) throw new PluginError("CANCELLED", "Cancelled");
  }

  async #backoff(
    attempt: number,
    url: string,
    reason: string,
    signal: AbortSignal | undefined = this.#signal,
  ): Promise<void> {
    const delay = Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (attempt - 1));
    this.#onRetry?.({ url, attempt, maxAttempts: this.retries + 1, delayMs: delay, reason });
    await sleep(delay + randomInt(this.jitterMs), signal);
  }

  /** Token bucket, serialised so parallel callers cannot drain it at once. */
  #takeToken(signal: AbortSignal | undefined = this.#signal): Promise<void> {
    if (!(this.requestsPerSecond > 0) || !Number.isFinite(this.requestsPerSecond)) {
      return Promise.resolve();
    }
    const next = this.#bucketQueue.then(() => this.#reserveToken(signal));
    this.#bucketQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #reserveToken(signal: AbortSignal | undefined = this.#signal): Promise<void> {
    this.#refill();
    if (this.#tokens < 1) {
      const waitMs = Math.ceil(((1 - this.#tokens) / this.requestsPerSecond) * 1000);
      await sleep(waitMs, signal);
      this.#refill();
    }
    this.#tokens = Math.max(0, this.#tokens - 1);
  }

  #refill(): void {
    const now = Date.now();
    const elapsedSeconds = Math.max(0, now - this.#lastRefill) / 1000;
    this.#lastRefill = now;
    this.#tokens = Math.min(this.#burst, this.#tokens + elapsedSeconds * this.requestsPerSecond);
  }

  #canSendCookieTo(url: string): boolean {
    if (!this.cookieHosts) return true;
    let hostname: string;
    try {
      hostname = new URL(url).hostname.toLowerCase();
    } catch {
      return false;
    }
    return hostMatchesCookieAllowlist(hostname, this.cookieHosts);
  }

  async #fetchWithScopedRedirects(url: string, init: RequestInit): Promise<Response> {
    let currentUrl = url;
    let currentInit: RequestInit = init;
    const maxRedirects = 5;
    for (let hops = 0; hops <= maxRedirects; hops += 1) {
      const response = await this.#fetch(currentUrl, currentInit);
      if (
        response.status !== 301 &&
        response.status !== 302 &&
        response.status !== 303 &&
        response.status !== 307 &&
        response.status !== 308
      ) {
        return response;
      }
      const location = response.headers.get("location");
      if (!location || hops === maxRedirects) return response;
      await discardBody(response);
      try {
        currentUrl = new URL(location, currentUrl).href;
      } catch (cause) {
        throw new PluginError("NETWORK", `Malformed redirect Location from ${currentUrl}`, {
          retryable: false,
          cause,
        });
      }
      this.#assertNetworkAllowed(currentUrl);
      const nextHeaders = { ...(currentInit.headers as Record<string, string>) };
      if (!this.#canSendCookieTo(currentUrl)) {
        delete nextHeaders["Cookie"];
        delete nextHeaders["cookie"];
      }
      const nextMethod =
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          (currentInit.method ?? "GET").toUpperCase() === "POST")
          ? "GET"
          : currentInit.method;
      currentInit = {
        ...currentInit,
        ...(nextMethod === undefined ? {} : { method: nextMethod }),
        headers: nextHeaders,
        ...(nextMethod === "GET" ? { body: undefined } : {}),
      };
    }
    return this.#fetch(currentUrl, currentInit);
  }
}

function hostMatchesCookieAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  for (const raw of allowlist) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    const base = pattern.startsWith("*.") ? pattern.slice(2) : pattern;
    if (hostname === base || hostname.endsWith(`.${base}`)) {
      return true;
    }
  }
  return false;
}

/** `Retry-After` in seconds or as an HTTP date; `null` when absent/invalid. */
export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number.parseFloat(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

async function peekBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, CHALLENGE_BODY_PEEK);
  } catch {
    return "";
  }
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* already consumed or closed */
  }
}
