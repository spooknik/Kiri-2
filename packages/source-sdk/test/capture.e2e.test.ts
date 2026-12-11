/**
 * End-to-end test of capture mode: a throwaway capture plugin, spawned the way
 * Kiri spawns it, reading its HTML from `withCaptures` and its images from a
 * fixture server. Covers descriptor validation, `NEEDS_CAPTURE` from
 * `resolve`, the sync loop's "awaiting capture" rules, `--limit` and the
 * network allow-list. The fixture server is reachable only because `runPlugin`
 * passes open fixture servers as `KIRI_TEST_FETCH_ORIGINS`; the plugin's
 * `spec.hosts` play no part in it.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Manifest } from "../src/manifest.js";
import {
  eventsOfType,
  makeTmpDir,
  readJsonFile,
  runPlugin,
  startFixtureServer,
  withCaptures,
  type Captures,
  type FixtureServer,
  type RunPluginResult,
} from "../src/testing.js";
import { makePng } from "./helpers/images.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkEntry = pathToFileURL(path.resolve(here, "..", "dist", "index.js")).href;

const HOSTS = ["www.capture.test", "capture.test"];
const CAPTURE = {
  hosts: HOSTS,
  pages: [
    { kind: "series", pattern: "^/series/[^/]+/$" },
    { kind: "chapter", pattern: "^/series/[^/]+/c\\d+/(pg-\\d+/)?$" },
  ],
  normalize: {
    canonicalHost: "www.capture.test",
    stripTrailingSegment: "/pg-\\d+/?$",
    trailingSlash: "add",
  },
  fetchHosts: ["*.cdn.capture.test"],
};
const SERIES_URL = "https://www.capture.test/series/demo/";
const chapterUrl = (n: number): string => `https://www.capture.test/series/demo/c${n}/`;

/**
 * The plugin: plain regex parsing; images on the fixture server in tests. A
 * chapter page saying BROKEN makes listPages fail; an image URL starting with
 * "capture:" makes downloadPage read another (uncaptured) page.
 */
const PLUGIN_SOURCE = `
import { definePlugin, parseError } from ${JSON.stringify(sdkEntry)};

const LIVE_HOSTS = ${JSON.stringify(HOSTS)};
const base = process.env.CAPDEMO_BASE;

definePlugin({
  id: "capdemo",
  hosts: LIVE_HOSTS,
  http: { requestsPerSecond: 0, jitterMs: 0, retries: 0, timeoutMs: 5000 },

  async resolve(url, ctx) {
    const parsed = new URL(url);
    if (!LIVE_HOSTS.includes(parsed.hostname)) return null;
    const match = /^\\/series\\/([^/]+)\\//.exec(parsed.pathname);
    if (!match) return null;
    const normalizedUrl = "https://www.capture.test/series/" + match[1] + "/";
    const html = await ctx.http.fetchText(normalizedUrl);
    const title = /<h1>([^<]+)<\\/h1>/.exec(html)?.[1];
    return { handled: true, normalizedUrl, slug: match[1], ...(title ? { title } : {}) };
  },

  async listChapters(series, ctx) {
    const html = await ctx.http.fetchText(series.normalizedUrl);
    const chapters = [...html.matchAll(/<a class="ch" href="([^"]+)">Chapter (\\d+)<\\/a>/g)].map(
      (m) => ({ slug: "c" + m[2], url: new URL(m[1], series.normalizedUrl).href, number: Number(m[2]) }),
    );
    if (chapters.length === 0) throw parseError("no chapters");
    return chapters;
  },

  async listPages(chapter, ctx) {
    const html = await ctx.http.fetchText(chapter.url);
    if (html.includes("BROKEN")) throw parseError("broken chapter page");
    return [...html.matchAll(/<img src="([^"]+)">/g)].map((m, i) => ({
      index: i + 1,
      url: m[1].replace("{base}", base ?? ""),
      referer: chapter.url,
    }));
  },

  async downloadPage(page, ctx) {
    if (page.url.startsWith("capture:")) await ctx.http.fetchText(page.url.slice(8));
    const { buffer } = await ctx.http.fetchBuffer(page.url, { referer: page.referer });
    return buffer;
  },
});
`;

let server: FixtureServer;
let siteDir: string;
let pluginDir: string;
let entry: string;
let outputDir: string;
let captures: Captures | undefined;

async function makePlugin(dir: string, descriptor: Record<string, unknown>): Promise<string> {
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "kiri-plugin.json"), JSON.stringify(descriptor, null, 2));
  await writeFile(path.join(dir, "src", "index.mjs"), PLUGIN_SOURCE);
  return path.join(dir, "src", "index.mjs");
}

beforeAll(async () => {
  siteDir = await makeTmpDir("kiri-capture-site-");
  await mkdir(path.join(siteDir, "img"), { recursive: true });
  for (const n of [1, 2, 3]) {
    await writeFile(path.join(siteDir, "img", `${n}.png`), makePng(4 + n, 6, [n, n, n]));
  }
  server = await startFixtureServer(siteDir);
  pluginDir = await makeTmpDir("kiri-capdemo-");
  entry = await makePlugin(pluginDir, {
    id: "capdemo",
    version: "0.0.1",
    entry: "./src/index.mjs",
    hosts: HOSTS,
    capabilities: ["network", "capture"],
    capture: CAPTURE,
  });
});

afterAll(async () => {
  await server.close();
  await rm(siteDir, { recursive: true, force: true });
  await rm(pluginDir, { recursive: true, force: true });
});

beforeEach(async () => {
  outputDir = await makeTmpDir("kiri-capture-out-");
  server.requests.length = 0;
});

afterEach(async () => {
  await captures?.close();
  captures = undefined;
  await rm(outputDir, { recursive: true, force: true });
});

const seriesHtml = `<html><h1>Demo Series</h1>
<a class="ch" href="c1/pg-1/">Chapter 1</a>
<a class="ch" href="c2/pg-1/">Chapter 2</a>
<a class="ch" href="c3/pg-1/">Chapter 3</a></html>`;
const chapterHtml = (images: string[]): string =>
  `<html>${images.map((src) => `<img src="${src}">`).join("")}</html>`;

async function capture(pages: Record<string, string>): Promise<Captures> {
  captures = await withCaptures(pages, CAPTURE as Parameters<typeof withCaptures>[1]);
  return captures;
}

function run(argv: string[], env: Record<string, string> = {}): Promise<RunPluginResult> {
  return runPlugin(entry, argv, {
    env: { CAPDEMO_BASE: server.baseUrl, ...(captures?.env ?? {}), ...env },
  });
}

function manifestFile(): Promise<Manifest> {
  return readJsonFile<Manifest>(path.join(outputDir, "manifest.json"));
}

describe("descriptor", () => {
  it("accepts a valid capture block at hello", async () => {
    const result = await run(["hello"]);
    expect(result.unparsed).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("refuses an invalid capture block, even for hello", async () => {
    const dir = await makeTmpDir("kiri-capdemo-bad-");
    try {
      const badEntry = await makePlugin(dir, {
        id: "capdemo",
        version: "0.0.1",
        hosts: HOSTS,
        capture: { ...CAPTURE, hosts: ["elsewhere.test"], pages: [{ kind: "x", pattern: "(" }] },
      });
      const result = await runPlugin(badEntry, ["hello"]);
      expect(result.events[0]).toMatchObject({ t: "hello", plugin: "capdemo" });
      expect(result.exitCode).toBe(1);
      expect(result.error).toMatchObject({ code: "INTERNAL", retryable: false });
      expect(result.error?.message).toMatch(/Invalid "capture" block/);
      expect(result.error?.message).toMatch(/elsewhere\.test/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("series page", () => {
  it("resolve without a series capture exits 8 with NEEDS_CAPTURE details", async () => {
    const result = await run(["resolve", "https://capture.test/series/demo/#x"]);
    expect(result.unparsed).toEqual([]);
    expect(result.exitCode).toBe(8);
    expect(result.error).toMatchObject({
      code: "NEEDS_CAPTURE",
      retryable: false,
      details: { url: SERIES_URL, kind: "series" },
    });
    expect(server.requests).toEqual([]);
  });

  it("resolve reads the captured series page", async () => {
    await capture({ [SERIES_URL]: seriesHtml });
    const result = await run(["resolve", "https://capture.test/series/demo/"]);
    expect(result.exitCode).toBe(0);
    expect(result.data).toMatchObject({ handled: true, title: "Demo Series" });
  });

  it("sync fails with NEEDS_CAPTURE when the series page is missing", async () => {
    await capture({ [`${chapterUrl(1)}`]: chapterHtml(["{base}/img/1.png"]) });
    const result = await run(["sync", SERIES_URL, "--output", outputDir]);
    expect(result.exitCode).toBe(8);
    expect(result.error?.details).toEqual({ url: SERIES_URL, kind: "series" });
    expect(server.requests).toEqual([]);
  });
});

describe("sync", () => {
  it("leaves uncaptured chapters pending: no downloading event, not failed", async () => {
    await capture({ [SERIES_URL]: seriesHtml });
    const result = await run(["sync", SERIES_URL, "--output", outputDir]);
    expect(result.unparsed).toEqual([]);
    expect(result.exitCode).toBe(0);
    expect(result.data).toEqual({
      chaptersTotal: 3,
      chaptersCompleted: 0,
      chaptersFailed: 0,
      pagesDownloaded: 0,
      chaptersAwaitingCapture: 3,
    });
    const statuses = eventsOfType(result.events, "chapter").map((event) => event.status);
    expect(statuses).toEqual(["pending", "pending", "pending"]);
    expect(eventsOfType(result.events, "progress").map((event) => event.phase)).not.toContain(
      "chapter",
    );
    const manifest = await manifestFile();
    expect(manifest.chapters.map((chapter) => chapter.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(manifest.chapters.every((chapter) => chapter.lastError === undefined)).toBe(true);
    expect(server.requests).toEqual([]);
  });

  it("downloads the chapters that were captured, under any pg-N URL", async () => {
    await capture({
      [SERIES_URL]: seriesHtml,
      // Captured from a different host spelling and page: both normalise away.
      "https://capture.test/series/demo/c2/pg-4/": chapterHtml([
        "{base}/img/1.png",
        "{base}/img/2.png",
      ]),
    });
    const result = await run(["sync", SERIES_URL, "--output", outputDir]);
    expect(result.exitCode).toBe(0);
    expect(result.data).toMatchObject({
      chaptersCompleted: 1,
      chaptersFailed: 0,
      pagesDownloaded: 2,
      chaptersAwaitingCapture: 2,
    });
    const manifest = await manifestFile();
    expect(Object.fromEntries(manifest.chapters.map((c) => [c.slug, c.status]))).toEqual({
      c1: "pending",
      c2: "completed",
      c3: "pending",
    });
    expect(server.requests.sort()).toEqual(["/img/1.png", "/img/2.png"]);
    const downloading = eventsOfType(result.events, "chapter").filter(
      (event) => event.status === "downloading",
    );
    expect(downloading.map((event) => event.slug)).toEqual(["c2"]);

    // The next capture arrives; a re-sync picks up exactly that chapter.
    await captures?.add(chapterUrl(3), chapterHtml(["{base}/img/3.png"]));
    const second = await run(["sync", SERIES_URL, "--output", outputDir]);
    expect(second.data).toMatchObject({
      chaptersCompleted: 2,
      pagesDownloaded: 1,
      chaptersAwaitingCapture: 1,
    });
  });

  it("--limit counts chapters attempted, not chapters waiting for capture", async () => {
    await capture({
      [SERIES_URL]: seriesHtml,
      [chapterUrl(2)]: chapterHtml(["{base}/img/2.png"]),
      [chapterUrl(3)]: chapterHtml(["{base}/img/3.png"]),
    });
    const result = await run(["sync", SERIES_URL, "--output", outputDir, "--limit", "1"]);
    expect(result.exitCode).toBe(0);
    // c1 is skipped (waiting), c2 uses the budget, c3 is left for the next run.
    expect(result.data).toMatchObject({ chaptersCompleted: 1, chaptersAwaitingCapture: 1 });
    const manifest = await manifestFile();
    expect(Object.fromEntries(manifest.chapters.map((c) => [c.slug, c.status]))).toEqual({
      c1: "pending",
      c2: "completed",
      c3: "pending",
    });
    const progress = eventsOfType(result.events, "progress").filter((p) => p.phase === "chapter");
    expect(progress).toEqual([
      { t: "progress", phase: "chapter", current: 1, total: 1, chapterSlug: "c2" },
    ]);
  });

  it("refuses image URLs outside fetchHosts without touching the network", async () => {
    await capture({
      [SERIES_URL]: seriesHtml,
      // Attacker-influenced HTML pointing at a host the plugin never declared.
      [chapterUrl(1)]: chapterHtml(["http://169.254.169.254/latest/meta-data"]),
      [chapterUrl(2)]: chapterHtml(["https://img.cdn.capture.test.invalid/1.png"]),
      // Loopback, but not an open fixture server's origin.
      [chapterUrl(3)]: chapterHtml(["http://127.0.0.1:1/1.png"]),
    });
    const result = await run(["sync", SERIES_URL, "--output", outputDir]);
    expect(result.exitCode).toBe(0);
    expect(result.data).toMatchObject({ chaptersFailed: 3, chaptersAwaitingCapture: 0 });
    const manifest = await manifestFile();
    const failed = manifest.chapters.filter((chapter) => chapter.status === "failed");
    expect(failed.map((chapter) => chapter.slug)).toEqual(["c1", "c2", "c3"]);
    for (const chapter of failed) expect(chapter.lastError).toMatch(/capture\.fetchHosts/);
    expect(server.requests).toEqual([]);
  });

  it("fails a chapter whose listPages throws without a downloading event first", async () => {
    await capture({ [SERIES_URL]: seriesHtml, [chapterUrl(1)]: "<html>BROKEN</html>" });
    const result = await run(["sync", SERIES_URL, "--output", outputDir]);
    expect(result.exitCode).toBe(0);
    expect(result.data).toMatchObject({ chaptersFailed: 1, chaptersAwaitingCapture: 2 });
    const c1 = eventsOfType(result.events, "chapter").filter((event) => event.slug === "c1");
    expect(c1.map((event) => event.status)).toEqual(["pending", "failed"]);
  });

  it("a capture missing during download gives the --limit budget back", async () => {
    await capture({
      [SERIES_URL]: seriesHtml,
      [chapterUrl(1)]: chapterHtml([`capture:${chapterUrl(9)}`]),
      [chapterUrl(2)]: chapterHtml(["{base}/img/2.png"]),
    });
    const result = await run(["sync", SERIES_URL, "--output", outputDir, "--limit", "1"]);
    expect(result.exitCode).toBe(0);
    expect(result.data).toMatchObject({
      chaptersCompleted: 1,
      chaptersFailed: 0,
      chaptersAwaitingCapture: 1,
    });
    const c1 = eventsOfType(result.events, "chapter").filter((event) => event.slug === "c1");
    expect(c1.map((event) => event.status)).toEqual(["pending", "downloading", "pending"]);
    const manifest = await manifestFile();
    expect(Object.fromEntries(manifest.chapters.map((c) => [c.slug, c.status]))).toEqual({
      c1: "pending",
      c2: "completed",
      c3: "pending",
    });
    for (const progress of eventsOfType(result.events, "progress")) {
      if (progress.phase === "chapter")
        expect(progress.current).toBeLessThanOrEqual(progress.total);
    }
  });
});
