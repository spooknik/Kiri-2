/**
 * The host's mirror of the SDK's capture rules (`capture-url.ts`).
 *
 * Two layers of agreement: the shared conformance fixture every copy of
 * `normalizeCaptureUrl` runs (SDK, this mirror, the extension), and a direct
 * comparison against the SDK's own `validateCaptureConfig` /
 * `normalizeCaptureUrl` on a battery of inputs. The comparison imports the
 * SDK, which only a test may do — the app itself never has it in its module
 * graph (see `sdk-link.ts`).
 */
import { describe, expect, it } from "vitest";
import * as sdk from "@kiri/source-sdk";
import fixture from "../../../../../packages/source-sdk/test/fixtures/capture-normalize.json";
import { pluginDescriptorSchema } from "@/lib/contracts/plugins";
import {
  captureKeyFor,
  hasBackreference,
  hasNestedQuantifier,
  htmlTitle,
  isCaptureHost,
  looksLikeChallengeHtml,
  matchCapturePage,
  normalizeCaptureUrl,
  readCaptureConfig,
  validateCaptureConfig,
  type CaptureConfig,
  type CaptureNormalizeOptions,
} from "@/lib/plugins/capture-url";

/** The fixture as typed data (JSON imports widen string unions to string). */
const CASES = fixture.cases as {
  name: string;
  input: string;
  options: CaptureNormalizeOptions;
  expected: string | null;
}[];

/** The capture block the Mangago plugin ships (packages/sources/mangago). */
const MANGAGO_CAPTURE = {
  hosts: ["www.mangago.me", "mangago.me"],
  pages: [
    { kind: "series", pattern: "^/read-manga/[^/?]+/?(?:\\?.*)?$" },
    { kind: "chapter", pattern: "^/read-manga/[^/?]+/[^/?][^?]*(?:\\?.*)?$" },
  ],
  normalize: {
    canonicalHost: "www.mangago.me",
    stripTrailingSegment: "/pg-\\d+/?$",
    trailingSlash: "add",
    stripQuery: true,
  },
  fetchHosts: ["*.mangapicgallery.com"],
};
const MANGAGO_HOSTS = ["www.mangago.me", "mangago.me"];

function mangago(): CaptureConfig {
  const result = validateCaptureConfig(MANGAGO_CAPTURE, MANGAGO_HOSTS);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.config;
}

/* -------------------------------------------------------------------------- */
/* Normalisation                                                              */
/* -------------------------------------------------------------------------- */

describe("normalizeCaptureUrl (server mirror of the SDK)", () => {
  it("runs the whole shared fixture", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(41);
  });

  for (const testCase of CASES) {
    it(testCase.name, () => {
      expect(normalizeCaptureUrl(testCase.input, testCase.options)).toBe(testCase.expected);
      // …and says exactly what the SDK says.
      expect(normalizeCaptureUrl(testCase.input, testCase.options)).toBe(
        sdk.normalizeCaptureUrl(testCase.input, testCase.options),
      );
    });
  }

  it("folds every Mangago spelling of a chapter onto one key", () => {
    const config = mangago();
    const key = "https://www.mangago.me/read-manga/mousetrap/mf/v01/c001/";
    for (const url of [
      "https://www.mangago.me/read-manga/mousetrap/mf/v01/c001/pg-1/",
      "https://mangago.me/read-manga/mousetrap/mf/v01/c001/pg-17/#top",
      "https://WWW.MANGAGO.ME/read-manga/mousetrap/mf/v01/c001/pg-3?x=1",
      "https://www.mangago.me/read-manga/mousetrap/mf/v01/c001",
    ]) {
      expect(captureKeyFor(url, config)).toBe(key);
    }
    expect(captureKeyFor("https://www.mangago.me/read-manga/mousetrap/", config)).toBe(
      "https://www.mangago.me/read-manga/mousetrap/",
    );
  });

  it("never rewrites a URL on some other host", () => {
    expect(captureKeyFor("https://example.com/read-manga/x/", mangago())).toBeNull();
    expect(isCaptureHost("https://mangago.me./x", mangago())).toBe(true);
    expect(isCaptureHost("ftp://mangago.me/x", mangago())).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Descriptor validation                                                      */
/* -------------------------------------------------------------------------- */

const VALIDATION_CASES: { name: string; capture: unknown; hosts?: string[] }[] = [
  { name: "the Mangago block", capture: MANGAGO_CAPTURE },
  {
    name: "the PLUGINS.md example",
    capture: {
      hosts: ["www.mangago.me", "mangago.me"],
      pages: [
        { kind: "series", pattern: "^/read-manga/[^/]+/$" },
        { kind: "chapter", pattern: "^/read-manga/[^/]+/.+/(pg-\\d+/)?$" },
      ],
      normalize: MANGAGO_CAPTURE.normalize,
      fetchHosts: ["*.mangapicgallery.com"],
    },
  },
  { name: "not an object", capture: ["x"] },
  { name: "no hosts", capture: { hosts: [], pages: MANGAGO_CAPTURE.pages } },
  {
    name: "a wildcard capture host",
    capture: { hosts: ["*.mangago.me"], pages: MANGAGO_CAPTURE.pages },
  },
  {
    name: "a host the descriptor does not cover",
    capture: { hosts: ["evil.example"], pages: MANGAGO_CAPTURE.pages },
  },
  {
    name: "a host covered by a descriptor wildcard",
    capture: { hosts: ["read.example.com"], pages: MANGAGO_CAPTURE.pages },
    hosts: ["*.example.com"],
  },
  {
    name: "an IP literal",
    capture: { hosts: ["127.0.0.1"], pages: MANGAGO_CAPTURE.pages },
    hosts: ["127.0.0.1"],
  },
  {
    name: "an underscore in a capture host",
    capture: { hosts: ["a_b.example.com"], pages: MANGAGO_CAPTURE.pages },
    hosts: ["*.example.com"],
  },
  {
    name: "21 hosts",
    capture: {
      hosts: Array.from({ length: 21 }, (_, index) => `h${index}.example.com`),
      pages: MANGAGO_CAPTURE.pages,
    },
    hosts: ["*.example.com"],
  },
  {
    name: "11 page rules",
    capture: {
      hosts: ["www.mangago.me"],
      pages: Array.from({ length: 11 }, () => ({ kind: "series", pattern: "^/x$" })),
    },
  },
  {
    name: "a 201-character pattern",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "a".repeat(201) }] },
  },
  {
    name: "a backreference",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/(a)\\1$" }] },
  },
  {
    name: "a named backreference",
    capture: {
      hosts: ["www.mangago.me"],
      pages: [{ kind: "series", pattern: "^/(?<x>a)\\k<x>$" }],
    },
  },
  {
    name: "an escaped backslash before a digit (fine)",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/a\\\\1$" }] },
  },
  {
    name: "a nested quantifier",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/(a+)+$" }] },
  },
  {
    name: "a nested {n,} quantifier",
    capture: {
      hosts: ["www.mangago.me"],
      pages: [{ kind: "series", pattern: "^/(?:a*){2,}$" }],
    },
  },
  {
    name: "a quantifier inside a class (fine)",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/([+*])+$" }] },
  },
  {
    name: "a pattern that does not compile",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "series", pattern: "^/(x$" }] },
  },
  {
    name: "an unknown page kind",
    capture: { hosts: ["www.mangago.me"], pages: [{ kind: "volume", pattern: "^/x$" }] },
  },
  {
    name: "a canonicalHost that is not a capture host",
    capture: {
      hosts: ["www.mangago.me"],
      pages: MANGAGO_CAPTURE.pages,
      normalize: { canonicalHost: "mangago.me" },
    },
  },
  {
    name: "bad normalize values",
    capture: {
      hosts: ["www.mangago.me"],
      pages: MANGAGO_CAPTURE.pages,
      normalize: { trailingSlash: "maybe", stripQuery: "yes", stripTrailingSegment: "(a+)+" },
    },
  },
  {
    name: "fetchHosts with a wildcard, an underscore and uppercase",
    capture: {
      hosts: ["www.mangago.me"],
      pages: MANGAGO_CAPTURE.pages,
      fetchHosts: ["*.MangaPicGallery.com", "iweb_2.cdn.example.com"],
    },
  },
  {
    name: "fetchHosts with a mid-label wildcard",
    capture: {
      hosts: ["www.mangago.me"],
      pages: MANGAGO_CAPTURE.pages,
      fetchHosts: ["cdn.*.example.com"],
    },
  },
  {
    name: "fetchHosts with an IP wildcard",
    capture: { hosts: ["www.mangago.me"], pages: MANGAGO_CAPTURE.pages, fetchHosts: ["*.0.0.1"] },
  },
  {
    name: "21 fetchHosts",
    capture: {
      hosts: ["www.mangago.me"],
      pages: MANGAGO_CAPTURE.pages,
      fetchHosts: Array.from({ length: 21 }, (_, index) => `c${index}.example.com`),
    },
  },
  {
    name: "fetchHosts that is not an array",
    capture: { hosts: ["www.mangago.me"], pages: MANGAGO_CAPTURE.pages, fetchHosts: "x.com" },
  },
];

describe("validateCaptureConfig (server mirror of the SDK)", () => {
  for (const testCase of VALIDATION_CASES) {
    it(`agrees with the SDK on ${testCase.name}`, () => {
      const hosts = testCase.hosts ?? MANGAGO_HOSTS;
      expect(validateCaptureConfig(testCase.capture, hosts)).toEqual(
        sdk.validateCaptureConfig(testCase.capture, hosts),
      );
    });
  }

  it("accepts the Mangago block and normalises it", () => {
    const config = mangago();
    expect(config.hosts).toEqual(["www.mangago.me", "mangago.me"]);
    expect(config.fetchHosts).toEqual(["*.mangapicgallery.com"]);
    expect(config.normalize?.canonicalHost).toBe("www.mangago.me");
  });

  it("refuses nested quantifiers but not a plain optional group", () => {
    expect(hasNestedQuantifier("^/(a+)+$")).toBe(true);
    expect(hasNestedQuantifier("^/(?:a*){2,}$")).toBe(true);
    expect(hasNestedQuantifier("^/read-manga/[^/]+/.+/(pg-\\d+/)?$")).toBe(false);
    expect(hasNestedQuantifier("^/([+*])+$")).toBe(false);
    expect(hasBackreference("^/(a)\\1$")).toBe(true);
    expect(hasBackreference("^/a\\\\1$")).toBe(false);
  });

  it("reads a stored block back, and refuses one that no longer validates", () => {
    expect(readCaptureConfig(mangago())).toEqual(mangago());
    expect(readCaptureConfig(null)).toBeNull();
    expect(readCaptureConfig({ hosts: ["www.mangago.me"], pages: [] })).toBeNull();
  });
});

describe("the descriptor schema's capture block", () => {
  const descriptor = (extra: Record<string, unknown>) => ({
    id: "mangago",
    name: "Mangago",
    version: "0.2.0",
    sdk: "^2.0.0-alpha.0",
    entry: "./src/index.mjs",
    hosts: MANGAGO_HOSTS,
    capabilities: ["network", "capture"],
    ...extra,
  });

  it("parses a capture plugin and stores the normalised block", () => {
    const parsed = pluginDescriptorSchema.parse(descriptor({ capture: MANGAGO_CAPTURE }));
    expect(parsed.capabilities).toContain("capture");
    expect(parsed.capture).toEqual(mangago());
  });

  it("leaves the key out entirely without a block", () => {
    const parsed = pluginDescriptorSchema.parse(descriptor({}));
    expect("capture" in parsed).toBe(false);
  });

  it("reports every problem under capture", () => {
    const result = pluginDescriptorSchema.safeParse(
      descriptor({
        capture: { hosts: ["evil.example"], pages: [{ kind: "series", pattern: "(a+)+" }] },
      }),
    );
    expect(result.success).toBe(false);
    const issues = result.success ? [] : result.error.issues;
    expect(issues.every((issue) => issue.path.join(".") === "capture")).toBe(true);
    expect(issues.map((issue) => issue.message).join(" ")).toMatch(/not covered/);
    expect(issues.map((issue) => issue.message).join(" ")).toMatch(/nest quantifiers/);
  });
});

/* -------------------------------------------------------------------------- */
/* Page matching                                                              */
/* -------------------------------------------------------------------------- */

describe("matchCapturePage", () => {
  it("tells Mangago series pages from chapter pages", () => {
    const { pages } = mangago();
    expect(matchCapturePage("https://www.mangago.me/read-manga/mousetrap/", pages)).toBe("series");
    expect(matchCapturePage("https://www.mangago.me/read-manga/mousetrap/?x=1", pages)).toBe(
      "series",
    );
    expect(
      matchCapturePage("https://www.mangago.me/read-manga/mousetrap/mf/v01/c001/pg-2/", pages),
    ).toBe("chapter");
    expect(matchCapturePage("https://www.mangago.me/genre/romance/", pages)).toBeNull();
    expect(matchCapturePage("not a url", pages)).toBeNull();
  });

  it("agrees with the SDK", () => {
    const { pages } = mangago();
    for (const url of [
      "https://www.mangago.me/read-manga/a/",
      "https://www.mangago.me/read-manga/a/b/c/",
      "https://www.mangago.me/",
      "https://www.mangago.me/read-manga/",
    ]) {
      expect(matchCapturePage(url, pages)).toBe(sdk.matchCapturePage(url, pages));
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Challenge pages                                                            */
/* -------------------------------------------------------------------------- */

describe("looksLikeChallengeHtml (mirror of the extension's looksLikeChallengePage)", () => {
  const page = (title: string, body = "<p>chapter list</p>") =>
    `<!DOCTYPE html><html><head><title>${title}</title></head><body>${body}</body></html>`;

  it("spots Cloudflare's interstitials by their exact title", () => {
    expect(looksLikeChallengeHtml(page("Just a moment..."))).toBe(true);
    expect(looksLikeChallengeHtml(page("Just a moment&hellip;"))).toBe(true);
    expect(looksLikeChallengeHtml(page("Just a moment…"))).toBe(true);
    expect(looksLikeChallengeHtml(page("Attention Required! | Cloudflare"))).toBe(true);
    expect(looksLikeChallengeHtml(page("Checking your browser before accessing x.com"))).toBe(true);
  });

  it("spots them by markers only Cloudflare's own pages carry", () => {
    for (const marker of [
      "<script>window._cf_chl_opt = {}</script>",
      '<form id="challenge-form">',
      '<div id="cf-error-details">',
      '<div id="cf-wrapper">',
    ]) {
      expect(looksLikeChallengeHtml(page("Mousetrap", marker))).toBe(true);
    }
  });

  it("accepts ordinary pages, including Cloudflare's injected script and lookalike titles", () => {
    expect(looksLikeChallengeHtml(page("Just a Moment, Please!"))).toBe(false);
    expect(looksLikeChallengeHtml(page("Just a moment more | Mangago"))).toBe(false);
    expect(
      looksLikeChallengeHtml(
        page(
          "Mousetrap | Mangago",
          '<script src="/cdn-cgi/challenge-platform/h/b/scripts/jsd/main.js"></script>',
        ),
      ),
    ).toBe(false);
    expect(looksLikeChallengeHtml("<html><body>no title at all</body></html>")).toBe(false);
  });

  it("reads the title with entities decoded and whitespace folded", () => {
    expect(htmlTitle("<title>\n  Tom &amp; Jerry &#x2014; ch. 1\n</title>")).toBe(
      "Tom & Jerry — ch. 1",
    );
    expect(htmlTitle("<TITLE data-x=1>A</TITLE>")).toBe("A");
    // Out-of-range numeric entities on untrusted HTML must never throw RangeError.
    expect(htmlTitle("<title>Bad &#999999999; and &#x110000;</title>")).toBe(
      "Bad &#999999999; and &#x110000;",
    );
    expect(looksLikeChallengeHtml("<title>&#999999999;</title>")).toBe(false);
  });
});
