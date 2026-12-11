/**
 * Capture-mode helpers of the Kiri Browser Bridge extension (`extension/`,
 * at the repo root — a sibling of `apps/`). Like `plugins-extension.test.ts`,
 * this imports the dependency-free ESM module `extension/capture.js` (no
 * `chrome.*` APIs) by relative path, since the extension has no build step
 * and isn't part of this workspace's package graph.
 *
 * `normalizeCaptureUrl` there mirrors the SDK's; both must pass the shared
 * conformance fixture in packages/source-sdk/test/fixtures.
 */
import { describe, expect, it } from "vitest";
import fixture from "../../../../packages/source-sdk/test/fixtures/capture-normalize.json";
import {
  captureDedupeKey,
  captureEntryForUrl,
  filterBatchChapters,
  hasBackreference,
  looksLikeChallengePage,
  matchCapturePage,
  nextBatchDelayMs,
  normalizeCaptureUrl,
  normalizeHostEntry,
  normalizeHostList,
  sameCapturePage,
} from "../../../../extension/capture.js";

describe("normalizeCaptureUrl (extension mirror of the SDK)", () => {
  for (const testCase of fixture.cases) {
    it(testCase.name, () => {
      expect(normalizeCaptureUrl(testCase.input, testCase.options)).toBe(testCase.expected);
    });
  }
});

const MANGAGO = {
  host: "www.mangago.me",
  pluginId: "mangago",
  pluginName: "Mangago",
  cookie: false,
  capture: {
    pages: [
      { kind: "series", pattern: "^/read-manga/[^/]+/$" },
      { kind: "chapter", pattern: "^/read-manga/[^/]+/.+/(pg-\\d+/?)?$" },
    ],
    normalize: {
      canonicalHost: "www.mangago.me",
      stripTrailingSegment: "pg-\\d+/?$",
      trailingSlash: "add",
    },
  },
};

describe("normalizeHostEntry", () => {
  it("treats an entry from an older server as a cookie host", () => {
    expect(normalizeHostEntry({ host: "Example.com", pluginId: "a", pluginName: "A" })).toEqual({
      host: "example.com",
      pluginId: "a",
      pluginName: "A",
      cookie: true,
      capture: null,
    });
  });

  it("drops an entry that wants neither cookies nor pages", () => {
    expect(normalizeHostEntry({ host: "example.com", cookie: false, capture: null })).toBeNull();
  });

  it("drops backreferences, bad regexes and rules past the tenth", () => {
    const entry = normalizeHostEntry({
      host: "example.com",
      cookie: false,
      capture: {
        pages: [
          { kind: "series", pattern: "^/(a)\\1$" },
          { kind: "series", pattern: "^/(?<x>a)\\k<x>$" },
          { kind: "series", pattern: "(bad" },
          ...Array.from({ length: 10 }, (_, index) => ({
            kind: "chapter",
            pattern: `^/c${index}$`,
          })),
        ],
      },
    });
    expect(entry?.capture?.pages.map((page: { pattern: string }) => page.pattern)).toEqual(
      Array.from({ length: 7 }, (_, index) => `^/c${index}$`),
    );
  });

  it("keeps well-formed normalize options only", () => {
    const entry = normalizeHostEntry({
      ...MANGAGO,
      capture: { ...MANGAGO.capture, normalize: { trailingSlash: "sideways", stripQuery: true } },
    });
    expect(entry?.capture?.normalize).toEqual({ stripQuery: true });
  });
});

describe("hasBackreference", () => {
  it("spots \\1 and \\k<name> but not an escaped backslash", () => {
    expect(hasBackreference("(a)\\1")).toBe(true);
    expect(hasBackreference("(?<n>a)\\k<n>")).toBe(true);
    expect(hasBackreference("a\\\\1")).toBe(false);
  });
});

describe("matching and dedupe", () => {
  const hosts = normalizeHostList([MANGAGO]);
  const entry = captureEntryForUrl("https://www.mangago.me/read-manga/mousetrap/", hosts);

  it("matches series and chapter pages on the exact https host only", () => {
    expect(entry?.host).toBe("www.mangago.me");
    expect(matchCapturePage(entry, "https://www.mangago.me/read-manga/mousetrap/")).toBe("series");
    expect(
      matchCapturePage(entry, "https://www.mangago.me/read-manga/mousetrap/mf/c053/pg-4/"),
    ).toBe("chapter");
    expect(captureEntryForUrl("http://www.mangago.me/read-manga/mousetrap/", hosts)).toBeNull();
    expect(captureEntryForUrl("https://x.www.mangago.me/read-manga/mousetrap/", hosts)).toBeNull();
    expect(
      captureEntryForUrl("https://u:p@www.mangago.me/read-manga/mousetrap/", hosts),
    ).toBeNull();
  });

  it("dedupes every pg-N page of a chapter to one key", () => {
    const keys = new Set(
      [1, 2, 30].map((page) =>
        captureDedupeKey(
          `https://www.mangago.me/read-manga/mousetrap/mf/c053/pg-${page}/#x`,
          entry?.capture?.normalize,
        ),
      ),
    );
    expect([...keys]).toEqual(["https://www.mangago.me/read-manga/mousetrap/mf/c053/"]);
  });
});

describe("looksLikeChallengePage", () => {
  it("flags Cloudflare's interstitial, block and error pages", () => {
    expect(looksLikeChallengePage({ title: "Just a moment...", html: "" })).toBe(true);
    expect(looksLikeChallengePage({ title: "Just a moment…", html: "" })).toBe(true);
    expect(
      looksLikeChallengePage({ title: "Checking your browser before accessing x.com", html: "" }),
    ).toBe(true);
    expect(looksLikeChallengePage({ title: "x", html: '<div id="cf-error-details">' })).toBe(true);
    expect(looksLikeChallengePage({ title: "x", html: "window._cf_chl_opt = {}" })).toBe(true);
  });

  it("does not flag a real page, even one with Cloudflare's detection script", () => {
    expect(looksLikeChallengePage({ title: "Just a Moment, Please!", html: "" })).toBe(false);
    expect(
      looksLikeChallengePage({
        title: "Mousetrap",
        html: '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
      }),
    ).toBe(false);
  });
});

describe("batch capture helpers", () => {
  const hosts = normalizeHostList([
    MANGAGO,
    { ...MANGAGO, host: "mangago.me" },
    {
      host: "other.example",
      pluginId: "other",
      pluginName: "Other",
      cookie: false,
      capture: {
        pages: [{ kind: "chapter", pattern: "^/ch/\\d+$" }],
        normalize: {},
      },
    },
  ]);
  const entry = captureEntryForUrl("https://www.mangago.me/read-manga/mousetrap/", hosts);

  it("keeps only same-plugin https chapter URLs, deduped and capped", () => {
    const filtered = filterBatchChapters(
      [
        // Valid chapter
        {
          chapterId: "c1",
          title: "Chapter 1",
          number: 1,
          url: "https://www.mangago.me/read-manga/mousetrap/mf/c001/pg-1/",
        },
        // Duplicate under another host/page spelling
        {
          chapterId: "c1-dup",
          title: "Chapter 1 dup",
          number: 1,
          url: "https://mangago.me/read-manga/mousetrap/mf/c001/pg-3/",
        },
        // Series page (not chapter) — rejected
        {
          chapterId: "s",
          title: "Series",
          number: null,
          url: "https://www.mangago.me/read-manga/mousetrap/",
        },
        // Different plugin — rejected
        { chapterId: "o", title: "Other", number: 1, url: "https://other.example/ch/1" },
        // Non-https / javascript — rejected
        { chapterId: "j", title: "Bad", number: 1, url: "javascript:alert(1)" },
        {
          chapterId: "http",
          title: "Insecure",
          number: 2,
          url: "http://www.mangago.me/read-manga/mousetrap/mf/c002/pg-1/",
        },
        // Second valid chapter
        {
          chapterId: "c2",
          title: "Chapter 2",
          number: 2,
          url: "https://www.mangago.me/read-manga/mousetrap/mf/c002/pg-1/",
        },
      ],
      entry,
      hosts,
      { limit: 1 },
    );
    expect(filtered).toEqual([
      {
        chapterId: "c1",
        title: "Chapter 1",
        number: 1,
        url: "https://www.mangago.me/read-manga/mousetrap/mf/c001/pg-1/",
        host: "www.mangago.me",
      },
    ]);
  });

  it("matches redirected chapter spellings with sameCapturePage", () => {
    expect(
      sameCapturePage(
        "https://mangago.me/read-manga/mousetrap/mf/c053/pg-1/",
        "https://www.mangago.me/read-manga/mousetrap/mf/c053/pg-2/#top",
        entry?.capture?.normalize,
      ),
    ).toBe(true);
    expect(
      sameCapturePage(
        "https://www.mangago.me/read-manga/mousetrap/mf/c052/pg-1/",
        "https://www.mangago.me/read-manga/mousetrap/mf/c053/pg-1/",
        entry?.capture?.normalize,
      ),
    ).toBe(false);
  });

  it("produces delays between 3.5s and 6.5s", () => {
    expect(nextBatchDelayMs(() => 0)).toBe(3500);
    expect(nextBatchDelayMs(() => 0.5)).toBe(5000);
    expect(nextBatchDelayMs(() => 0.999)).toBe(6497);
  });
});
