import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  CAPTURE_LIMITS,
  CaptureStore,
  hasBackreference,
  hasNestedQuantifier,
  parseTestFetchOrigins,
  hostMatchesPattern,
  matchCapturePage,
  normalizeCaptureUrl,
  parseCaptureConfig,
  validateCaptureConfig,
  type CaptureConfig,
  type CaptureNormalizeOptions,
} from "../src/capture.js";
import { PluginError } from "../src/errors.js";
import { HttpClient, type FetchLike } from "../src/http.js";
import { withCaptures, type Captures } from "../src/testing.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/* -------------------------------------------------------------------------- */
/* Normalisation — the shared conformance fixture                             */
/* -------------------------------------------------------------------------- */

interface ConformanceCase {
  name: string;
  input: string;
  options: CaptureNormalizeOptions;
  expected: string | null;
}

const conformance = JSON.parse(
  await readFile(path.join(here, "fixtures", "capture-normalize.json"), "utf8"),
) as { cases: ConformanceCase[] };

describe("normalizeCaptureUrl (conformance fixture)", () => {
  it("has cases", () => {
    expect(conformance.cases.length).toBeGreaterThan(20);
  });

  it.each(conformance.cases.map((entry) => [entry.name, entry] as const))("%s", (_name, entry) => {
    expect(normalizeCaptureUrl(entry.input, entry.options)).toBe(entry.expected);
  });

  it("is idempotent on every case", () => {
    for (const entry of conformance.cases) {
      if (entry.expected === null) continue;
      expect(normalizeCaptureUrl(entry.expected, entry.options), entry.name).toBe(entry.expected);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Patterns and hosts                                                         */
/* -------------------------------------------------------------------------- */

describe("hasBackreference", () => {
  it("finds numbered and named backreferences", () => {
    expect(hasBackreference("(a)\\1")).toBe(true);
    expect(hasBackreference("(?<n>a)\\k<n>")).toBe(true);
    expect(hasBackreference("^/a/(\\d+)/\\9$")).toBe(true);
  });

  it("ignores escaped backslashes and ordinary escapes", () => {
    expect(hasBackreference("a\\\\1")).toBe(false);
    expect(hasBackreference("^/read-manga/[^/]+/\\d+/$")).toBe(false);
    expect(hasBackreference("\\0")).toBe(false);
    expect(hasBackreference("trailing\\")).toBe(false);
  });
});

describe("hasNestedQuantifier", () => {
  it("finds quantified groups that contain a quantifier", () => {
    for (const pattern of ["(x+)+", "(.+)*", "(?:a*){2,}", "((a)+)+", "^/(\\w+/)+$", "(a|b+)*"]) {
      expect(hasNestedQuantifier(pattern), pattern).toBe(true);
    }
  });

  it("allows ordinary patterns", () => {
    for (const pattern of [
      "^/read-manga/[^/]+/.+/(pg-\\d+/)?$",
      "^/series/[^/]+/$",
      "(ab)+",
      "(a+)b+",
      "[(+)]+",
      "\\(a+\\)+",
      "(a+)?",
    ]) {
      expect(hasNestedQuantifier(pattern), pattern).toBe(false);
    }
  });
});

describe("parseTestFetchOrigins", () => {
  it("accepts loopback origins with an explicit port", () => {
    expect(
      parseTestFetchOrigins("http://127.0.0.1:5000, http://LOCALHOST:5001/,https://[::1]:8443"),
    ).toEqual(["http://127.0.0.1:5000", "http://localhost:5001", "https://[::1]:8443"]);
    expect(parseTestFetchOrigins(undefined)).toEqual([]);
    expect(parseTestFetchOrigins("")).toEqual([]);
  });

  it("ignores the whole value when any entry is not a bare loopback origin", () => {
    for (const bad of [
      "http://127.0.0.1",
      "http://127.0.0.1:80",
      "http://10.0.0.1:5000",
      "http://example.com:5000",
      "http://127.0.0.1:5000/path",
      "http://u:p@127.0.0.1:5000",
      "ftp://127.0.0.1:21",
      "127.0.0.1:5000",
    ]) {
      expect(parseTestFetchOrigins(`http://127.0.0.1:4000,${bad}`), bad).toEqual([]);
    }
  });
});

describe("hostMatchesPattern", () => {
  it("matches exact hosts and one wildcard label", () => {
    expect(hostMatchesPattern("cdn.example.com", "cdn.example.com")).toBe(true);
    expect(hostMatchesPattern("CDN.Example.com.", "cdn.example.com")).toBe(true);
    expect(hostMatchesPattern("img1.example.com", "*.example.com")).toBe(true);
    expect(hostMatchesPattern("iweb_2.mangapicgallery.com", "*.mangapicgallery.com")).toBe(true);
    expect(hostMatchesPattern("example.com", "*.example.com")).toBe(false);
    expect(hostMatchesPattern("a.b.example.com", "*.example.com")).toBe(false);
    expect(hostMatchesPattern("evilexample.com", "*.example.com")).toBe(false);
    expect(hostMatchesPattern("other.com", "example.com")).toBe(false);
  });
});

describe("matchCapturePage", () => {
  const pages = [
    { kind: "series" as const, pattern: "^/read-manga/[^/]+/$" },
    { kind: "chapter" as const, pattern: "^/read-manga/[^/]+/.+/(pg-\\d+/)?$" },
  ];

  it("tests path + query and returns the first matching kind", () => {
    expect(matchCapturePage("https://www.mangago.me/read-manga/x/", pages)).toBe("series");
    expect(matchCapturePage("https://www.mangago.me/read-manga/x/mf/c1/pg-2/", pages)).toBe(
      "chapter",
    );
    expect(matchCapturePage("https://www.mangago.me/genre/all/", pages)).toBeNull();
    expect(matchCapturePage("not a url", pages)).toBeNull();
    expect(
      matchCapturePage("https://e.com/list?page=2", [{ kind: "series", pattern: "\\?page=\\d+$" }]),
    ).toBe("series");
  });
});

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

const MANGAGO_HOSTS = ["www.mangago.me", "mangago.me"];
const MANGAGO_CAPTURE = {
  hosts: ["www.mangago.me", "Mangago.me"],
  pages: [
    { kind: "series", pattern: "^/read-manga/[^/]+/$" },
    { kind: "chapter", pattern: "^/read-manga/[^/]+/.+/(pg-\\d+/)?$" },
  ],
  normalize: {
    canonicalHost: "www.mangago.me",
    stripTrailingSegment: "/pg-\\d+/?$",
    trailingSlash: "add",
    stripQuery: true,
  },
  fetchHosts: ["*.mangapicgallery.com"],
};

function errorsOf(value: unknown, hosts: readonly string[] = MANGAGO_HOSTS): string[] {
  const result = validateCaptureConfig(value, hosts);
  return result.ok ? [] : result.errors;
}

describe("validateCaptureConfig", () => {
  it("accepts the Mangago block and normalises it", () => {
    const result = validateCaptureConfig(MANGAGO_CAPTURE, MANGAGO_HOSTS);
    expect(result).toEqual({
      ok: true,
      config: {
        hosts: ["www.mangago.me", "mangago.me"],
        pages: MANGAGO_CAPTURE.pages,
        normalize: MANGAGO_CAPTURE.normalize,
        fetchHosts: ["*.mangapicgallery.com"],
      },
    });
  });

  it("defaults fetchHosts to none and leaves normalize out", () => {
    const result = validateCaptureConfig(
      { hosts: ["example.com"], pages: [{ kind: "series", pattern: "^/s/" }] },
      ["example.com"],
    );
    expect(result).toEqual({
      ok: true,
      config: {
        hosts: ["example.com"],
        pages: [{ kind: "series", pattern: "^/s/" }],
        fetchHosts: [],
      },
    });
  });

  it("accepts a capture host covered by a wildcard descriptor host", () => {
    expect(
      errorsOf({ hosts: ["www.example.com"], pages: [{ kind: "series", pattern: "^/" }] }, [
        "*.example.com",
      ]),
    ).toEqual([]);
  });

  it("requires capture hosts to be exact and a subset of the descriptor hosts", () => {
    const pages = [{ kind: "series", pattern: "^/" }];
    expect(errorsOf({ hosts: ["other.com"], pages })).toEqual([
      'capture.hosts[0] "other.com" is not covered by the descriptor\'s hosts',
    ]);
    expect(errorsOf({ hosts: ["*.mangago.me"], pages })[0]).toMatch(/exact hostname/);
    expect(errorsOf({ hosts: ["www.mangago.me:443"], pages })[0]).toMatch(/exact hostname/);
    expect(errorsOf({ hosts: ["https://www.mangago.me"], pages })[0]).toMatch(/exact hostname/);
    expect(errorsOf({ hosts: ["localhost"], pages }, ["localhost"])[0]).toMatch(/exact hostname/);
    expect(errorsOf({ hosts: ["a_b.mangago.me"], pages }, ["*.mangago.me"])[0]).toMatch(
      /exact hostname/,
    );
    expect(errorsOf({ hosts: ["127.0.0.1"], pages }, ["127.0.0.1"])[0]).toMatch(/exact hostname/);
    expect(errorsOf({ hosts: [], pages })[0]).toMatch(/non-empty/);
    expect(errorsOf({ hosts: "www.mangago.me", pages })[0]).toMatch(/non-empty/);
  });

  it("limits and checks the page rules", () => {
    const hosts = ["www.mangago.me"];
    const rule = { kind: "series", pattern: "^/a/$" };
    expect(errorsOf({ hosts, pages: Array.from({ length: 11 }, () => rule) })).toEqual([
      "capture.pages may have at most 10 rules",
    ]);
    expect(errorsOf({ hosts, pages: Array.from({ length: 10 }, () => rule) })).toEqual([]);
    expect(errorsOf({ hosts, pages: [] })[0]).toMatch(/non-empty/);
    expect(errorsOf({ hosts, pages: [{ kind: "volume", pattern: "^/" }] })).toEqual([
      'capture.pages[0].kind must be "series" or "chapter"',
    ]);
    expect(errorsOf({ hosts, pages: [{ kind: "series", pattern: "a".repeat(201) }] })).toEqual([
      "capture.pages[0].pattern must be at most 200 characters",
    ]);
    expect(errorsOf({ hosts, pages: [{ kind: "series", pattern: "a".repeat(200) }] })).toEqual([]);
    expect(errorsOf({ hosts, pages: [{ kind: "series", pattern: "^/(a" }] })[0]).toMatch(
      /^capture\.pages\[0\]\.pattern does not compile/,
    );
    expect(errorsOf({ hosts, pages: [{ kind: "chapter", pattern: "^/(a)\\1$" }] })).toEqual([
      "capture.pages[0].pattern must not use backreferences",
    ]);
    expect(errorsOf({ hosts, pages: [{ kind: "chapter", pattern: "^/(.+)+$" }] })).toEqual([
      "capture.pages[0].pattern must not nest quantifiers (e.g. (a+)+)",
    ]);
    expect(errorsOf({ hosts, pages: [{ kind: "chapter", pattern: "" }] })).toEqual([
      "capture.pages[0].pattern must be a non-empty string",
    ]);
    expect(errorsOf({ hosts, pages: ["^/a/$"] })).toEqual(["capture.pages[0] must be an object"]);
  });

  it("checks normalize", () => {
    const base = { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/" }] };
    expect(errorsOf({ ...base, normalize: { canonicalHost: "mangago.me" } })).toEqual([
      "capture.normalize.canonicalHost must be one of capture.hosts",
    ]);
    expect(errorsOf({ ...base, normalize: { canonicalHost: "*.mangago.me" } })[0]).toMatch(
      /exact hostname/,
    );
    expect(errorsOf({ ...base, normalize: { stripTrailingSegment: "(x)\\1" } })).toEqual([
      "capture.normalize.stripTrailingSegment must not use backreferences",
    ]);
    expect(errorsOf({ ...base, normalize: { stripTrailingSegment: "[" } })[0]).toMatch(
      /does not compile/,
    );
    expect(errorsOf({ ...base, normalize: { trailingSlash: "always" } })).toEqual([
      'capture.normalize.trailingSlash must be "add", "strip" or "keep"',
    ]);
    expect(errorsOf({ ...base, normalize: { stripQuery: "yes" } })).toEqual([
      "capture.normalize.stripQuery must be a boolean",
    ]);
    expect(errorsOf({ ...base, normalize: "pg" })).toEqual(["capture.normalize must be an object"]);
  });

  it("checks fetchHosts", () => {
    const base = { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/" }] };
    expect(errorsOf({ ...base, fetchHosts: ["cdn.example.com", "*.example.net"] })).toEqual([]);
    for (const bad of [
      "*",
      "**.example.com",
      "a.*.example.com",
      "https://cdn.x",
      "cdn.x:80",
      7,
      "127.0.0.1",
      "169.254.169.254",
      "*.0.0.1",
    ]) {
      expect(errorsOf({ ...base, fetchHosts: [bad] }), String(bad)).toHaveLength(1);
    }
    expect(errorsOf({ ...base, fetchHosts: "cdn.example.com" })).toEqual([
      "capture.fetchHosts must be an array of hostnames",
    ]);
  });

  it("reports every problem at once, and parseCaptureConfig throws INTERNAL with them", () => {
    const value = { hosts: ["other.com"], pages: [{ kind: "x", pattern: "(" }] };
    expect(errorsOf(value)).toHaveLength(3);
    expect(errorsOf(null)).toEqual(["capture must be an object"]);
    let thrown: unknown;
    try {
      parseCaptureConfig(value, MANGAGO_HOSTS);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PluginError);
    expect((thrown as PluginError).code).toBe("INTERNAL");
    expect((thrown as PluginError).message).toMatch(/other\.com.*; .*kind.*; .*compile/);
  });
});

/* -------------------------------------------------------------------------- */
/* Capture store + HttpClient                                                 */
/* -------------------------------------------------------------------------- */

const CONFIG: CaptureConfig = parseCaptureConfig(MANGAGO_CAPTURE, MANGAGO_HOSTS);
const SERIES = "https://www.mangago.me/read-manga/velvet_harbor/";
const CHAPTER = "https://www.mangago.me/read-manga/velvet_harbor/mf/v01/c001/";

let server: Server;
let baseUrl: string;
let hits: string[];
let captures: Captures | undefined;

beforeAll(async () => {
  server = createServer((request, response) => {
    hits.push(request.url ?? "");
    if (request.url === "/redirect-to-capture-host") {
      response.writeHead(302, { location: SERIES });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("network");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  hits = [];
});

afterEach(async () => {
  await captures?.close();
  captures = undefined;
});

function client(
  overrides: ConstructorParameters<typeof HttpClient>[0] = {},
  config: CaptureConfig = CONFIG,
): HttpClient {
  return new HttpClient({
    jitterMs: 0,
    requestsPerSecond: 0,
    backoffMs: 10,
    retries: 2,
    timeoutMs: 2000,
    env: {},
    capture: config,
    ...overrides,
  });
}

async function rejection(promise: Promise<unknown>): Promise<PluginError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PluginError);
    return error as PluginError;
  }
  throw new Error("expected the call to reject");
}

describe("HttpClient in capture mode", () => {
  it("serves capture-host pages from the capture directory, without the network", async () => {
    captures = await withCaptures(
      {
        [SERIES]: "<h1>series</h1>",
        // Stored under a raw URL: the lookup normalises both sides.
        "https://mangago.me/read-manga/velvet_harbor/mf/v01/c001/pg-1/": "<p>chapter</p>",
      },
      CONFIG,
    );
    const http = client({ captureDir: captures.dir });
    expect(await http.fetchText(SERIES)).toBe("<h1>series</h1>");
    expect(await http.fetchText(`${SERIES}#chapters`)).toBe("<h1>series</h1>");
    expect(await http.fetchText(`${CHAPTER}pg-7/`)).toBe("<p>chapter</p>");
    expect(await http.fetchText(CHAPTER.replace("www.", ""))).toBe("<p>chapter</p>");
    expect(hits).toEqual([]);
  });

  it("writes the index the way Kiri does", async () => {
    captures = await withCaptures(
      { [`${CHAPTER}pg-2/`]: "<p>c</p>", [SERIES]: { html: "<p>s</p>", capturedAt: "2026-01-01" } },
      CONFIG,
    );
    const index = JSON.parse(await readFile(path.join(captures.dir, "index.json"), "utf8"));
    expect(index).toEqual([
      { url: CHAPTER, file: "page-001.html", capturedAt: expect.any(String), kind: "chapter" },
      { url: SERIES, file: "page-002.html", capturedAt: "2026-01-01", kind: "series" },
    ]);
    expect(captures.env).toEqual({ KIRI_CAPTURE_DIR: captures.dir });
  });

  it("reads KIRI_CAPTURE_DIR from the environment and keeps capture mode in withOptions", async () => {
    captures = await withCaptures({ [SERIES]: "s" }, CONFIG);
    const http = client({ env: captures.env }).withOptions({ requestsPerSecond: 1 });
    expect(http.capture).toEqual(CONFIG);
    expect(await http.fetchText(SERIES)).toBe("s");
    await expect(http.fetchBuffer(`${baseUrl}/x`)).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("throws NEEDS_CAPTURE with { url, kind } for a page not captured yet", async () => {
    captures = await withCaptures({ [SERIES]: "s" }, CONFIG);
    const http = client({ captureDir: captures.dir });
    const error = await rejection(http.fetchText(`${CHAPTER}pg-3/?x=1`));
    expect(error.code).toBe("NEEDS_CAPTURE");
    expect(error.retryable).toBe(false);
    expect(error.exitCode).toBe(8);
    expect(error.details).toEqual({ url: CHAPTER, kind: "chapter" });
    expect(error.toEvent()).toMatchObject({ details: { url: CHAPTER, kind: "chapter" } });

    // A later capture is picked up by `add` (and a fresh client reads the index again).
    await captures.add(CHAPTER, "<p>now</p>");
    expect(await client({ captureDir: captures.dir }).fetchText(CHAPTER)).toBe("<p>now</p>");
    expect(hits).toEqual([]);
  });

  it("treats a missing capture directory or index as nothing captured", async () => {
    const error = await rejection(client().fetchText(SERIES));
    expect(error.code).toBe("NEEDS_CAPTURE");
    expect(error.details).toEqual({ url: SERIES, kind: "series" });

    captures = await withCaptures({}, CONFIG);
    await writeFile(path.join(captures.dir, "index.json"), "[]");
    expect((await rejection(client({ captureDir: captures.dir }).fetchText(SERIES))).code).toBe(
      "NEEDS_CAPTURE",
    );
  });

  it("serves fetchJson from a capture too", async () => {
    const config: CaptureConfig = {
      ...CONFIG,
      pages: [{ kind: "series", pattern: "^/api/series\\?id=\\d+$" }],
      normalize: { canonicalHost: "www.mangago.me" },
    };
    captures = await withCaptures({ "https://www.mangago.me/api/series?id=7": '{"a":1}' }, config);
    const http = client({ captureDir: captures.dir }, config);
    expect(await http.fetchJson("https://mangago.me/api/series?id=7")).toEqual({ a: 1 });
  });

  it("refuses a capture-host URL that no pages rule could ever capture", async () => {
    const error = await rejection(client().fetchText("https://www.mangago.me/genre/all/"));
    expect(error.code).toBe("INTERNAL");
    expect(error.message).toMatch(/capture\.pages/);
  });

  it("refuses POST to a capture host", async () => {
    const error = await rejection(client().fetchText(SERIES, { method: "POST", body: "x" }));
    expect(error.code).toBe("INTERNAL");
  });

  it("never fetches a capture host: fetchBuffer and fetchWithRetry are INTERNAL", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response("x");
    };
    const http = client({ fetchImpl });
    expect((await rejection(http.fetchBuffer(`${SERIES}cover.jpg`))).code).toBe("INTERNAL");
    expect((await rejection(http.fetchWithRetry(SERIES))).code).toBe("INTERNAL");
    expect(calls).toBe(0);
  });

  it("only reaches fetchHosts over the network", async () => {
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      seen.push(input);
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
    };
    const http = client({ fetchImpl });
    await http.fetchBuffer("https://iweb_2.mangapicgallery.com/r/1.png");
    for (const url of [
      "https://mangapicgallery.com/r/1.png",
      "https://a.b.mangapicgallery.com/r/1.png",
      "https://evil.example/r/1.png",
      "http://127.0.0.1:3000/api/admin",
      "file:///etc/passwd",
      "data:text/plain,hi",
    ]) {
      const error = await rejection(http.fetchBuffer(url));
      expect(error.code, url).toBe("INTERNAL");
    }
    expect(seen).toEqual(["https://iweb_2.mangapicgallery.com/r/1.png"]);
  });

  it("refuses a redirect off the allow-list, without retrying", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    };
    const error = await rejection(
      client({ fetchImpl }).fetchBuffer("https://img.mangapicgallery.com/1.png"),
    );
    expect(error.code).toBe("INTERNAL");
    expect(error.message).toMatch(/169\.254\.169\.254/);
    expect(calls).toBe(1);
  });

  it("lets a test origin through (exact port), but not into a capture host", async () => {
    const http = client({ testFetchOrigins: [baseUrl] });
    expect(await http.fetchText(`${baseUrl}/image`)).toBe("network");
    const error = await rejection(http.fetchText(`${baseUrl}/redirect-to-capture-host`));
    expect(error.code).toBe("INTERNAL");
    expect(error.message).toMatch(/capture host/);
    // Same host, another port: not that origin.
    const otherPort = baseUrl.replace(/:\d+$/, ":1");
    expect((await rejection(http.fetchText(`${otherPort}/x`))).code).toBe("INTERNAL");
    expect(hits).toEqual(["/image", "/redirect-to-capture-host"]);
  });

  it("reads test origins from KIRI_TEST_FETCH_ORIGINS, all-or-nothing", async () => {
    expect(
      await client({ env: { KIRI_TEST_FETCH_ORIGINS: baseUrl } }).fetchText(`${baseUrl}/a`),
    ).toBe("network");
    const poisoned = client({
      env: { KIRI_TEST_FETCH_ORIGINS: `${baseUrl},https://evil.example:443` },
    });
    expect((await rejection(poisoned.fetchText(`${baseUrl}/b`))).code).toBe("INTERNAL");
    expect(hits).toEqual(["/a"]);
  });

  it("matches capture hosts case- and trailing-dot-insensitively", async () => {
    const http = client(
      { fetchImpl: async () => new Response("x") },
      {
        ...CONFIG,
        hosts: ["WWW.Mangago.me"],
      },
    );
    expect(http.isCaptureUrl("https://www.mangago.me./read-manga/x/")).toBe(true);
    expect((await rejection(http.fetchBuffer("https://WWW.MANGAGO.ME./a.png"))).code).toBe(
      "INTERNAL",
    );
    expect((await rejection(http.fetchText("https://www.mangago.me./read-manga/x/"))).code).toBe(
      "NEEDS_CAPTURE",
    );
  });

  it("turns a malformed redirect Location into a final NETWORK error", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location: "http://[::1" } });
    };
    const error = await rejection(
      client({ fetchImpl }).fetchBuffer("https://img.mangapicgallery.com/1.png"),
    );
    expect(error.code).toBe("NETWORK");
    expect(error.retryable).toBe(false);
    expect(calls).toBe(1);
  });

  it("changes nothing for a plugin without capture mode", async () => {
    const http = new HttpClient({ jitterMs: 0, requestsPerSecond: 0, env: {} });
    expect(http.capture).toBeUndefined();
    expect(http.isCaptureUrl(SERIES)).toBe(false);
    expect(await http.fetchText(`${baseUrl}/plain`)).toBe("network");
  });
});

describe("CaptureStore", () => {
  it("ignores malformed and path-escaping index entries, newest capture wins", async () => {
    captures = await withCaptures({}, CONFIG);
    await writeFile(path.join(captures.dir, "a.html"), "old");
    await writeFile(path.join(captures.dir, "b.html"), "new");
    await writeFile(
      path.join(captures.dir, "index.json"),
      JSON.stringify([
        { url: SERIES, file: "a.html", capturedAt: "2026-01-01T00:00:00Z", kind: "series" },
        { url: SERIES, file: "b.html", capturedAt: "2026-02-01T00:00:00Z", kind: "series" },
        { url: CHAPTER, file: "../outside.html", capturedAt: "", kind: "chapter" },
        { url: CHAPTER, file: "c.html", kind: "volume" },
        "junk",
        { url: 5, file: "a.html", kind: "series" },
      ]),
    );
    const store = new CaptureStore(CONFIG, captures.dir);
    expect(await store.read(SERIES)).toBe("new");
    expect([...(await store.entries()).keys()]).toEqual([SERIES]);
    expect((await rejection(store.read(CHAPTER))).code).toBe("NEEDS_CAPTURE");
  });

  it("ignores entries off the capture hosts or with unsafe file names; dates compare as dates", async () => {
    captures = await withCaptures({}, CONFIG);
    await writeFile(path.join(captures.dir, "a.html"), "older");
    await writeFile(path.join(captures.dir, "b.html"), "newer");
    await writeFile(
      path.join(captures.dir, "index.json"),
      JSON.stringify([
        // As strings "a" would win; as dates "b" is the newer capture.
        { url: SERIES, file: "a.html", capturedAt: "2026-01-02T00:00:00+05:00", kind: "series" },
        { url: SERIES, file: "b.html", capturedAt: "2026-01-01T23:00:00Z", kind: "series" },
        { url: "https://evil.example/read-manga/velvet_harbor/", file: "a.html", kind: "series" },
        { url: CHAPTER, file: "C:evil.html", capturedAt: "", kind: "chapter" },
        { url: CHAPTER, file: "a\nb.html", capturedAt: "", kind: "chapter" },
      ]),
    );
    const store = new CaptureStore(CONFIG, captures.dir);
    expect(await store.read(SERIES)).toBe("newer");
    expect([...(await store.entries()).keys()]).toEqual([SERIES]);
  });

  it("refuses symlinks and oversized files", async () => {
    captures = await withCaptures({ [SERIES]: "s" }, CONFIG);
    const index = JSON.parse(await readFile(path.join(captures.dir, "index.json"), "utf8"));
    const target = path.join(captures.dir, "real.html");
    await writeFile(target, "real");
    let linked = true;
    try {
      await symlink(target, path.join(captures.dir, "link.html"));
    } catch {
      linked = false; // Windows without symlink rights: skip that half.
    }
    if (linked) {
      await writeFile(
        path.join(captures.dir, "index.json"),
        JSON.stringify([{ ...index[0], file: "link.html" }]),
      );
      const error = await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES));
      expect(error.code).toBe("INTERNAL");
      expect(error.message).toMatch(/regular file/);
    }

    await writeFile(
      path.join(captures.dir, "big.html"),
      "x".repeat(CAPTURE_LIMITS.maxPageBytes + 1),
    );
    await writeFile(
      path.join(captures.dir, "index.json"),
      JSON.stringify([{ ...index[0], file: "big.html" }]),
    );
    expect((await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES))).message).toMatch(
      /larger than/,
    );

    await writeFile(
      path.join(captures.dir, "index.json"),
      " ".repeat(CAPTURE_LIMITS.maxIndexBytes + 1),
    );
    expect((await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES))).message).toMatch(
      /index\.json is larger/,
    );

    const dirAsFile = path.join(captures.dir, "dir.html");
    await mkdir(dirAsFile);
    await writeFile(
      path.join(captures.dir, "index.json"),
      JSON.stringify([{ ...index[0], file: "dir.html" }]),
    );
    expect((await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES))).code).toBe(
      "INTERNAL",
    );
  });

  it("fails loudly on an index that is not a JSON array", async () => {
    captures = await withCaptures({}, CONFIG);
    await writeFile(path.join(captures.dir, "index.json"), "{");
    expect((await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES))).code).toBe(
      "INTERNAL",
    );
    await writeFile(path.join(captures.dir, "index.json"), "{}");
    expect((await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES))).code).toBe(
      "INTERNAL",
    );
  });

  it("removes a page with withCaptures.remove", async () => {
    captures = await withCaptures({ [SERIES]: "s" }, CONFIG);
    await captures.remove(SERIES);
    expect((await rejection(new CaptureStore(CONFIG, captures.dir).read(SERIES))).code).toBe(
      "NEEDS_CAPTURE",
    );
  });
});
