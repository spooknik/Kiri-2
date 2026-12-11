/**
 * Capture mode end to end, for real: the Browser Bridge endpoints
 * (`GET /api/plugins/hosts`, `POST /api/plugins/captures`), resolve and
 * sync of a capture plugin as a real subprocess reading `KIRI_CAPTURE_DIR`,
 * the debounced and follow-up syncs, NEEDS_CAPTURE handling, the auto-sync
 * skip and retention.
 *
 * The plugin is `test/capture-plugin`, a Mangago-shaped capture plugin whose
 * images ride inside the captured chapter page, so nothing touches the
 * network. The only mock is `@/lib/auth/session`.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTestUser,
  mockCurrentUser,
  resetDatabase,
  routeContext,
} from "../../../test/factories";
import { FIXTURE_SITE, SDK_DIR } from "../../../test/plugin-fixtures";

import { POST as capturesRoute } from "@/app/api/plugins/captures/route";
import { GET as pendingCapturesRoute } from "@/app/api/plugins/captures/pending/route";
import { GET as hostsRoute } from "@/app/api/plugins/hosts/route";
import { POST as resolveRoute } from "@/app/api/plugins/resolve/route";
import { GET as getSourceRoute, PUT as putSourceRoute } from "@/app/api/series/[id]/source/route";
import { POST as syncRoute } from "@/app/api/series/[id]/source/sync/route";

import type { SessionUser } from "@/lib/auth/types";
import type {
  ExtensionHostsResponse,
  PluginView,
  ResolveUrlResponse,
  SourceView,
} from "@/lib/contracts/plugins";
import { pluginsDir } from "@/lib/content/store";
import { resetEnvCache } from "@/lib/env";
import "@/lib/jobs/handlers";
import { processJobsUntilIdle, stopJobRunner } from "@/lib/jobs/runner";
import { runAutoSyncSweep, stopAutoSyncScheduler } from "@/lib/plugins/auto-sync";
import {
  CAPTURE_PLUGIN_BYTE_CAP,
  cancelCaptureSyncs,
  flushCaptureSyncs,
  openHtml,
  pendingCaptureSyncs,
  purgeCaptures,
  queueFollowUpSync,
} from "@/lib/plugins/captures";
import { isEncryptedWithCurrentKey } from "@/lib/crypto";
import { uninstallPlugin } from "@/lib/plugins/installer";
import { extensionToken } from "@/lib/plugins/extension-token";
import { extensionHosts, listPlugins, scanPlugins } from "@/lib/plugins/registry";
import { clearResolveCache } from "@/lib/plugins/resolve";
import { linkSdk } from "@/lib/plugins/sdk-link";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, resetRateLimits } from "@/lib/rate-limit";
import { runRetention } from "@/lib/retention";
import { updateAppSettings } from "@/lib/settings";

vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  getCurrentUser: vi.fn(),
}));

const ORIGIN = "http://localhost:3000";
const PLUGIN_ID = "capture-test";
const CAPTURE_PLUGIN_DIR = path.resolve(__dirname, "..", "..", "..", "test", "capture-plugin");
const BASE = "https://www.capture.test";
const SERIES_URL = `${BASE}/series/velvet-harbor/`;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A real 1-page PNG from the template's fixture site, base64 for the chapter page. */
const PNG_B64 = readFileSync(
  path.join(FIXTURE_SITE, "series", "starlight-express", "chapters", "1", "p01.png"),
).toString("base64");

let dataRoot: string;

beforeAll(async () => {
  dataRoot = mkdtempSync(path.join(tmpdir(), "kiri-captures-"));
  process.env.DATA_ROOT = dataRoot;
  process.env.KIRI_SDK_DIR = SDK_DIR;
  process.env.KIRI_PLUGIN_SANDBOX = "off";
  resetEnvCache();

  const dir = path.join(pluginsDir(), PLUGIN_ID);
  cpSync(CAPTURE_PLUGIN_DIR, dir, { recursive: true });
  await linkSdk(dir);
}, 60_000);

afterAll(() => {
  cancelCaptureSyncs();
  stopJobRunner();
  stopAutoSyncScheduler();
  delete process.env.KIRI_SDK_DIR;
  delete process.env.KIRI_PLUGIN_SANDBOX;
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* Windows may still hold the SDK junction; the OS cleans temp dirs */
  }
  resetEnvCache();
});

beforeEach(async () => {
  await resetDatabase();
  await prisma.capturedPage.deleteMany({});
  cancelCaptureSyncs();
  clearResolveCache();
  resetRateLimits();
  await scanPlugins();
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function seriesPage(title = "Velvet Harbor", chapters = 3): string {
  const links = Array.from(
    { length: chapters },
    (_, index) =>
      `<a class="ch" href="/series/velvet-harbor/c${index + 1}/p-1/" data-n="${index + 1}">Chapter ${index + 1}</a>`,
  ).join("\n");
  return `<!DOCTYPE html><html><head><title>${title} | Capture Test</title></head><body><h1>${title}</h1>${links}</body></html>`;
}

function chapterPage(pages = 2): string {
  const images = Array.from({ length: pages }, () => `<div data-img="${PNG_B64}"></div>`).join("");
  return `<!DOCTYPE html><html><head><title>Chapter</title></head><body>${images}</body></html>`;
}

function chapterUrl(n: number, page = 1, host = "www.capture.test"): string {
  return `https://${host}/series/velvet-harbor/c${n}/p-${page}/`;
}

function json(url: string, method: string, body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function postCapture(
  body: unknown,
  token: string | null = extensionToken(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await capturesRoute(
    json(
      `${ORIGIN}/api/plugins/captures`,
      "POST",
      body,
      token === null ? {} : { authorization: `Bearer ${token}` },
    ),
    routeContext({}),
  );
  return {
    status: response.status,
    body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
  };
}

function capture(url: string, html: string, capturedAt?: string) {
  return postCapture({ url, html, capturedAt, userAgent: "Mozilla/5.0 (Test)" });
}

async function seedSeries(user: SessionUser, title = "Velvet Harbor"): Promise<string> {
  const series = await prisma.series.create({
    data: { title, sortTitle: title.toLowerCase(), createdById: user.id },
  });
  return series.id;
}

async function configure(user: SessionUser, seriesId: string, url: string) {
  mockCurrentUser(user);
  const response = await putSourceRoute(
    json(`${ORIGIN}/api/series/${seriesId}/source`, "PUT", { url }),
    routeContext({ id: seriesId }),
  );
  return { status: response.status, body: (await response.json().catch(() => null)) as unknown };
}

async function resolve(user: SessionUser, url: string): Promise<ResolveUrlResponse> {
  mockCurrentUser(user);
  const response = await resolveRoute(
    json(`${ORIGIN}/api/plugins/resolve`, "POST", { url }),
    routeContext({}),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as ResolveUrlResponse;
}

async function sourceView(user: SessionUser, seriesId: string): Promise<SourceView> {
  mockCurrentUser(user);
  const response = await getSourceRoute(
    new NextRequest(`${ORIGIN}/api/series/${seriesId}/source`),
    routeContext({ id: seriesId }),
  );
  return (await response.json()) as SourceView;
}

async function drain(): Promise<void> {
  await processJobsUntilIdle({ timeoutMs: 120_000 });
}

function describeJob(job: {
  status: string;
  errorCode: string | null;
  error: string | null;
  outputLog: string | null;
}): string {
  return `${job.status} (${job.errorCode ?? "-"}): ${job.error ?? "-"}\n${job.outputLog ?? ""}`;
}

async function syncJobs(seriesId: string) {
  return prisma.job.findMany({
    where: { seriesId, kind: "SOURCE_SYNC" },
    orderBy: { createdAt: "asc" },
  });
}

/** Capture the series page, bind it, and let the first sync finish. */
async function bindCapturedSeries(user: SessionUser): Promise<string> {
  expect((await capture(SERIES_URL, seriesPage())).status).toBe(200);
  const seriesId = await seedSeries(user);
  const configured = await configure(user, seriesId, SERIES_URL);
  expect(configured.status).toBe(200);
  await drain();
  return seriesId;
}

/* -------------------------------------------------------------------------- */
/* Registry and the hosts endpoint                                            */
/* -------------------------------------------------------------------------- */

describe("a capture plugin in the registry", () => {
  it("stores the validated capture block and shows the badge capability", async () => {
    const row = await prisma.plugin.findUniqueOrThrow({ where: { id: PLUGIN_ID } });
    expect(row.status).toBe("ENABLED");
    expect(row.captureConfig).toMatchObject({
      hosts: ["www.capture.test", "capture.test"],
      fetchHosts: [],
      normalize: { canonicalHost: "www.capture.test", trailingSlash: "add" },
    });
    const view = (await listPlugins()).find((plugin: PluginView) => plugin.id === PLUGIN_ID);
    expect(view).toMatchObject({ capture: true });
    expect(view?.capabilities).toContain("capture");
  });

  it("lists its capture hosts for the extension, with pages and normalize", async () => {
    const unauthorized = await hostsRoute(
      new NextRequest(`${ORIGIN}/api/plugins/hosts`),
      routeContext({}),
    );
    expect(unauthorized.status).toBe(401);

    const response = await hostsRoute(
      new NextRequest(`${ORIGIN}/api/plugins/hosts`, {
        headers: { authorization: `Bearer ${extensionToken()}` },
      }),
      routeContext({}),
    );
    expect(response.status).toBe(200);
    const { hosts } = (await response.json()) as ExtensionHostsResponse;
    expect(hosts.map((entry) => entry.host)).toEqual(["www.capture.test", "capture.test"]);
    for (const entry of hosts) {
      expect(entry).toMatchObject({
        pluginId: PLUGIN_ID,
        pluginName: "Capture Test",
        cookie: false,
        capture: {
          pages: [
            { kind: "series", pattern: expect.any(String) },
            { kind: "chapter", pattern: expect.any(String) },
          ],
          normalize: { canonicalHost: "www.capture.test", stripQuery: true },
        },
      });
    }
  });
});

/* -------------------------------------------------------------------------- */
/* POST /api/plugins/captures                                                 */
/* -------------------------------------------------------------------------- */

describe("POST /api/plugins/captures", () => {
  it("refuses a request without the extension token before reading anything", async () => {
    const result = await postCapture({ url: SERIES_URL, html: seriesPage() }, null);
    expect(result.status).toBe(401);
    const wrong = await postCapture({ url: SERIES_URL, html: seriesPage() }, "nope");
    expect(wrong.status).toBe(401);
    expect(await prisma.capturedPage.count()).toBe(0);
  });

  it("stores an unmatched series page under its normalised key, encrypted", async () => {
    const result = await capture(
      "https://Capture.test/series/velvet-harbor?utm_source=x#top",
      seriesPage(),
      "2026-12-10T20:15:00Z",
    );
    expect(result).toEqual({ status: 200, body: { matched: null, queued: false } });

    const row = await prisma.capturedPage.findFirstOrThrow({ where: { pluginId: PLUGIN_ID } });
    expect(row.url).toBe(SERIES_URL);
    expect(row.kind).toBe("series");
    expect(row.bytes).toBe(Buffer.byteLength(seriesPage()));
    expect(row.capturedAt.toISOString()).toBe("2026-12-10T20:15:00.000Z");
    expect(Buffer.from(row.htmlEnc).includes(Buffer.from("Velvet Harbor"))).toBe(false);
    expect(openHtml(row.htmlEnc)).toBe(seriesPage());
  });

  it("does not rewrite an identical page, and still answers normally", async () => {
    await capture(SERIES_URL, seriesPage());
    const before = await prisma.capturedPage.findFirstOrThrow({});
    const again = await capture(`${SERIES_URL}?again=1`, seriesPage());
    expect(again.status).toBe(200);
    expect(again.body).toHaveProperty("matched", null);
    const after = await prisma.capturedPage.findFirstOrThrow({});
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());

    await capture(SERIES_URL, seriesPage("Velvet Harbor (new)"));
    const changed = await prisma.capturedPage.findFirstOrThrow({});
    expect(changed.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(await prisma.capturedPage.count()).toBe(1);
  });

  it("clamps a capture time from the future", async () => {
    await capture(SERIES_URL, seriesPage(), "2999-01-01T00:00:00Z");
    const row = await prisma.capturedPage.findFirstOrThrow({});
    expect(row.capturedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("answers 404 for a host no capture plugin handles", async () => {
    const result = await capture("https://elsewhere.example/series/x/", seriesPage());
    expect(result.status).toBe(404);
    // The template plugin claims localhost but has no capture block.
    expect((await capture("http://localhost/series/x/", seriesPage())).status).toBe(404);
  });

  it("answers 422 for a path no pattern matches", async () => {
    const result = await capture(`${BASE}/genres/romance/`, seriesPage());
    expect(result.status).toBe(422);
    expect(result.body).toMatchObject({ error: { code: "NOT_A_CAPTURE_PAGE" } });
  });

  it("refuses a Cloudflare challenge page so it never replaces a good capture", async () => {
    await capture(SERIES_URL, seriesPage());
    const challenge = await capture(
      SERIES_URL,
      "<html><head><title>Just a moment...</title></head><body><script>window._cf_chl_opt={}</script></body></html>",
    );
    expect(challenge.status).toBe(422);
    expect(challenge.body).toMatchObject({ error: { code: "CHALLENGE_PAGE" } });
    expect(openHtml((await prisma.capturedPage.findFirstOrThrow({})).htmlEnc)).toBe(seriesPage());

    // Cloudflare's injected script on an ordinary page is not a challenge.
    const injected = seriesPage().replace(
      "</body>",
      '<script src="/cdn-cgi/challenge-platform/h/b/scripts/jsd/main.js"></script></body>',
    );
    expect((await capture(SERIES_URL, injected)).status).toBe(200);
  });

  it("answers 400 for a malformed body and 413 for an oversized page", async () => {
    expect((await postCapture("{not json")).status).toBe(400);
    expect((await postCapture({ url: SERIES_URL })).status).toBe(400);
    expect((await postCapture({ url: `${BASE}/${"x".repeat(2100)}`, html: "<p>" })).status).toBe(
      400,
    );
    const huge = await postCapture({ url: SERIES_URL, html: "x".repeat(5_000_001) });
    expect(huge.status).toBe(413);
    // 5 MB of characters but more than 5 MB of UTF-8.
    const wide = await postCapture({ url: SERIES_URL, html: "é".repeat(2_600_000) });
    expect(wide.status).toBe(413);
  });

  it("answers 429 once the instance's bucket is empty", async () => {
    for (let index = 0; index < 60; index += 1) {
      checkRateLimit("plugins:captures", { capacity: 60, refillPerSecond: 1 });
    }
    const result = await capture(SERIES_URL, seriesPage());
    expect(result.status).toBe(429);
  });

  it("answers 507 when the plugin's storage cap would be exceeded", async () => {
    await prisma.capturedPage.create({
      data: {
        pluginId: PLUGIN_ID,
        url: `${BASE}/series/other/`,
        kind: "series",
        htmlEnc: new Uint8Array([1]),
        sha256: "x",
        bytes: CAPTURE_PLUGIN_BYTE_CAP - 10,
        capturedAt: new Date(),
      },
    });
    const result = await capture(SERIES_URL, seriesPage());
    expect(result.status).toBe(507);
    expect(result.body).toMatchObject({ error: { code: "STORAGE_FULL" } });
  });
});

describe("GET /api/plugins/captures/pending", () => {
  async function getPending(url: string | null, token: string | null = extensionToken()) {
    const query = url === null ? "" : `?url=${encodeURIComponent(url)}`;
    const response = await pendingCapturesRoute(
      new NextRequest(`${ORIGIN}/api/plugins/captures/pending${query}`, {
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      }),
      routeContext({}),
    );
    return {
      status: response.status,
      body: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    };
  }

  it("refuses requests without a valid token and validates url", async () => {
    expect((await getPending(SERIES_URL, null)).status).toBe(401);
    expect((await getPending(SERIES_URL, "bad")).status).toBe(401);
    expect((await getPending(null)).status).toBe(400);
    expect((await getPending("https://elsewhere.example/series/x/")).status).toBe(404);
    expect((await getPending(`${BASE}/genres/romance/`)).status).toBe(422);
  });

  it("returns awaiting chapters for a series or chapter URL, excluding captured ones", async () => {
    const user = await createTestUser();
    expect(await getPending(SERIES_URL)).toEqual({
      status: 200,
      body: {
        matched: false,
        seriesId: null,
        seriesTitle: null,
        seriesUrl: null,
        awaitingCount: 0,
        capturedPendingCount: 0,
        chapters: [],
      },
    });

    const seriesId = await bindCapturedSeries(user);
    const fromSeries = await getPending("https://capture.test/series/velvet-harbor");
    expect(fromSeries.status).toBe(200);
    expect(fromSeries.body).toMatchObject({
      matched: true,
      seriesId,
      seriesTitle: "Velvet Harbor",
      seriesUrl: SERIES_URL,
      awaitingCount: 3,
      capturedPendingCount: 0,
    });

    // Capturing chapter 1 drops it from awaiting; querying from chapter 2's URL still resolves the series.
    await capture(chapterUrl(1), chapterPage(1));
    cancelCaptureSyncs();
    // A FAILED chapter whose capture is missing still needs to be offered for re-capture.
    await prisma.chapter.updateMany({
      where: { seriesId, slug: "chapter-3" },
      data: { status: "FAILED", lastError: "transient CDN 522" },
    });
    const fromChapter = await getPending(chapterUrl(2, 5, "capture.test"));
    expect(fromChapter.status).toBe(200);
    expect(fromChapter.body).toMatchObject({
      matched: true,
      seriesId,
      seriesTitle: "Velvet Harbor",
      awaitingCount: 2,
      capturedPendingCount: 1,
    });
    expect((fromChapter.body["chapters"] as { url: string }[]).map((ch) => ch.url)).toEqual([
      chapterUrl(2),
      chapterUrl(3),
    ]);
  }, 120_000);
});

/* -------------------------------------------------------------------------- */
/* Resolve                                                                    */
/* -------------------------------------------------------------------------- */

describe("resolving a capture-plugin URL", () => {
  it("asks for the page first, then resolves from the capture", async () => {
    const user = await createTestUser();

    const before = await resolve(user, "https://capture.test/series/velvet-harbor");
    expect(before).toMatchObject({
      handled: false,
      needsCapture: true,
      pluginId: PLUGIN_ID,
      pluginName: "Capture Test",
      captureUrl: SERIES_URL,
      captureKind: "series",
    });

    // Adding the series before the page is captured explains what to do.
    const seriesId = await seedSeries(user);
    const refused = await configure(user, seriesId, SERIES_URL);
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      error: { code: "NEEDS_CAPTURE", details: { pluginId: PLUGIN_ID, captureUrl: SERIES_URL } },
    });

    await capture(SERIES_URL, seriesPage());
    const after = await resolve(user, "https://capture.test/series/velvet-harbor");
    expect(after).toMatchObject({
      handled: true,
      needsCapture: false,
      pluginId: PLUGIN_ID,
      normalizedUrl: SERIES_URL,
      title: "Velvet Harbor",
    });
  }, 60_000);

  it("drops a cached answer when a new capture of the page arrives", async () => {
    const user = await createTestUser();
    await capture(SERIES_URL, seriesPage("Old Title"));
    expect((await resolve(user, SERIES_URL)).title).toBe("Old Title");
    expect((await resolve(user, SERIES_URL)).title).toBe("Old Title"); // cached

    await capture("https://capture.test/series/velvet-harbor/", seriesPage("New Title"));
    expect((await resolve(user, SERIES_URL)).title).toBe("New Title");
  }, 60_000);
});

/* -------------------------------------------------------------------------- */
/* Sync                                                                       */
/* -------------------------------------------------------------------------- */

describe("syncing a capture source", () => {
  it("lists chapters from the series capture and leaves them waiting for theirs", async () => {
    const user = await createTestUser();
    const seriesId = await bindCapturedSeries(user);

    const [job] = await syncJobs(seriesId);
    expect(job && describeJob(job)).toContain("SUCCEEDED");
    expect(job?.resultJson).toMatchObject({
      chaptersCreated: 3,
      chaptersAwaitingCapture: 3,
      capturesProvided: 1,
      followUpQueued: false,
      pluginResult: { chaptersTotal: 3, chaptersCompleted: 0, chaptersAwaitingCapture: 3 },
    });

    const chapters = await prisma.chapter.findMany({
      where: { seriesId },
      orderBy: { sortIndex: "asc" },
    });
    expect(chapters.map((chapter) => chapter.status)).toEqual(["PENDING", "PENDING", "PENDING"]);
    expect(chapters[0]?.sourceUrl).toBe(chapterUrl(1));

    const view = await sourceView(user, seriesId);
    expect(view.status).toBe("READY");
    expect(view.plugin).toMatchObject({ id: PLUGIN_ID, capture: true, needsCookie: false });
    expect(view.capture).toMatchObject({
      seriesUrl: SERIES_URL,
      awaitingCount: 3,
      capturedPendingCount: 0,
    });
    expect(view.capture?.seriesCapturedAt).not.toBeNull();
    expect(view.capture?.awaiting.map((item) => item.url)).toEqual([
      chapterUrl(1),
      chapterUrl(2),
      chapterUrl(3),
    ]);

    // Nothing reads the capture directory after the run: it is gone.
    expect(job?.outputLog).toContain("Capture mode: 1 captured page(s)");
  }, 120_000);

  it("downloads a chapter once its page is captured, under any spelling", async () => {
    const user = await createTestUser();
    const seriesId = await bindCapturedSeries(user);
    await prisma.notification.deleteMany({});

    // Page 2 of chapter 1, on the bare host: the same capture key as …/c1/p-1/.
    const sent = await capture(chapterUrl(1, 2, "capture.test"), chapterPage(2));
    expect(sent).toEqual({
      status: 200,
      body: { matched: "chapter", seriesTitle: "Velvet Harbor", queued: true },
    });
    const source = await prisma.source.findUniqueOrThrow({ where: { seriesId } });
    expect(pendingCaptureSyncs()).toEqual([source.id]);

    const before = await sourceView(user, seriesId);
    expect(before.capture).toMatchObject({
      awaitingCount: 2,
      capturedPendingCount: 1,
      syncScheduled: true,
    });

    expect(await flushCaptureSyncs()).toBe(1);
    await drain();

    const jobs = await syncJobs(seriesId);
    const last = jobs.at(-1);
    expect(last && describeJob(last)).toContain("SUCCEEDED");
    expect(last?.configJson).toMatchObject({ autoSync: true });
    expect(last?.resultJson).toMatchObject({ chaptersAwaitingCapture: 2, newChapters: 1 });

    const chapter = await prisma.chapter.findFirstOrThrow({
      where: { seriesId, slug: "chapter-1" },
      include: { pages: true },
    });
    expect(chapter.status).toBe("COMPLETED");
    expect(chapter.pages).toHaveLength(2);

    // A completed chapter no longer needs its page.
    expect(await prisma.capturedPage.count({ where: { kind: "chapter" } })).toBe(0);
    const after = await sourceView(user, seriesId);
    expect(after.capture).toMatchObject({
      awaitingCount: 2,
      capturedPendingCount: 0,
      syncScheduled: false,
    });
  }, 120_000);

  it("does not loop infinitely when an unreadable capture row is present", async () => {
    const user = await createTestUser();
    const seriesId = await bindCapturedSeries(user);

    // Simulate a chapter capture encrypted under a retired APP_SECRET (corrupt envelope).
    await prisma.capturedPage.create({
      data: {
        pluginId: PLUGIN_ID,
        url: `${BASE}/series/velvet-harbor/c1/`,
        kind: "chapter",
        htmlEnc: new Uint8Array([1, 2, 3, 4]),
        sha256: "corrupt",
        bytes: 100,
        capturedAt: new Date(),
      },
    });

    mockCurrentUser(user);
    const response = await syncRoute(
      json(`${ORIGIN}/api/series/${seriesId}/source/sync`, "POST", { kind: "sync" }),
      routeContext({ id: seriesId }),
    );
    expect(response.status).toBe(202);
    await drain();

    const jobs = await syncJobs(seriesId);
    // Initial bind sync + 1 manual sync; no follow-up loop from the unreadable row.
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.resultJson).toMatchObject({
      capturesProvided: 1,
      followUpQueued: false,
    });
  }, 120_000);

  it("keeps a completed chapter's capture when another series still needs it", async () => {
    const user = await createTestUser();
    const seriesA = await bindCapturedSeries(user);
    const seriesB = await seedSeries(user, "Velvet Harbor (Copy)");
    await prisma.source.create({
      data: { seriesId: seriesB, pluginId: PLUGIN_ID, normalizedUrl: SERIES_URL, status: "READY" },
    });
    await prisma.chapter.create({
      data: {
        seriesId: seriesB,
        slug: "chapter-1",
        title: "Chapter 1",
        number: 1,
        status: "PENDING",
        sourceUrl: chapterUrl(1),
        sortIndex: 0,
      },
    });

    await capture(chapterUrl(1), chapterPage(1));
    cancelCaptureSyncs();

    mockCurrentUser(user);
    expect(
      (
        await syncRoute(
          json(`${ORIGIN}/api/series/${seriesA}/source/sync`, "POST", { kind: "sync" }),
          routeContext({ id: seriesA }),
        )
      ).status,
    ).toBe(202);
    await drain();

    expect(
      (await prisma.chapter.findFirstOrThrow({ where: { seriesId: seriesA, slug: "chapter-1" } }))
        .status,
    ).toBe("COMPLETED");
    // Series B's chapter-1 is still PENDING, so the capture must stay.
    expect(await prisma.capturedPage.count({ where: { kind: "chapter" } })).toBe(1);
  }, 120_000);

  it("queues one follow-up when pages were captured before the chapter list was known", async () => {
    const user = await createTestUser();
    await capture(SERIES_URL, seriesPage());
    await capture(chapterUrl(2), chapterPage(1));

    const seriesId = await seedSeries(user);
    expect((await configure(user, seriesId, SERIES_URL)).status).toBe(200);
    await drain();

    const jobs = await syncJobs(seriesId);
    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.resultJson).toMatchObject({ capturesProvided: 1, followUpQueued: true });
    expect(jobs[1] && describeJob(jobs[1])).toContain("SUCCEEDED");
    expect(jobs[1]?.resultJson).toMatchObject({ capturesProvided: 2, followUpQueued: false });
    expect(
      (await prisma.chapter.findFirstOrThrow({ where: { seriesId, slug: "chapter-2" } })).status,
    ).toBe("COMPLETED");
  }, 120_000);

  it("parks the source on NEEDS_CAPTURE without failing it or notifying anyone", async () => {
    const user = await createTestUser();
    const seriesId = await seedSeries(user);
    await prisma.source.create({
      data: { seriesId, pluginId: PLUGIN_ID, normalizedUrl: SERIES_URL, status: "PENDING" },
    });

    mockCurrentUser(user);
    const response = await syncRoute(
      json(`${ORIGIN}/api/series/${seriesId}/source/sync`, "POST", { kind: "sync" }),
      routeContext({ id: seriesId }),
    );
    expect(response.status).toBe(202);
    await drain();

    const [job] = await syncJobs(seriesId);
    expect(job?.status).toBe("FAILED");
    expect(job?.errorCode).toBe("NEEDS_CAPTURE");
    expect(job?.attempt).toBe(1); // not retried

    const source = await prisma.source.findUniqueOrThrow({ where: { seriesId } });
    expect(source.status).toBe("PENDING");
    expect(source.lastErrorCode).toBe("NEEDS_CAPTURE");
    expect(await prisma.notification.count({ where: { type: "SYNC_FAILED" } })).toBe(0);

    const view = await sourceView(user, seriesId);
    expect(view.capture).toMatchObject({ seriesUrl: SERIES_URL, seriesCapturedAt: null });

    // The page arrives: the call to action goes away and a sync is queued.
    const sent = await capture(SERIES_URL, seriesPage());
    expect(sent.body).toEqual({ matched: "series", seriesTitle: "Velvet Harbor", queued: true });
    expect(
      (await prisma.source.findUniqueOrThrow({ where: { seriesId } })).lastErrorCode,
    ).toBeNull();
    await flushCaptureSyncs();
    await drain();
    expect((await prisma.source.findUniqueOrThrow({ where: { seriesId } })).status).toBe("READY");
    expect(await prisma.chapter.count({ where: { seriesId } })).toBe(3);
  }, 120_000);

  it("is never picked by the auto-sync sweep", async () => {
    const user = await createTestUser();
    const seriesId = await bindCapturedSeries(user);
    await updateAppSettings({ autoSyncEnabled: true, autoSyncIntervalMinutes: 60 });
    const longAgo = new Date(Date.now() - 30 * DAY_MS);
    await prisma.source.update({
      where: { seriesId },
      data: { lastSyncedAt: longAgo, createdAt: longAgo },
    });
    expect(await runAutoSyncSweep()).toBe(0);
  }, 120_000);

  it("works under the Node permission model with a read-only capture directory", async () => {
    process.env.KIRI_PLUGIN_SANDBOX = "on";
    resetEnvCache();
    try {
      const user = await createTestUser();
      await capture(chapterUrl(1), chapterPage(1));
      const seriesId = await bindCapturedSeries(user);
      const jobs = await syncJobs(seriesId);
      const last = jobs.at(-1);
      expect(last && describeJob(last)).toContain("SUCCEEDED");
      expect(last?.resultJson).toMatchObject({ sandboxed: true });
      expect(
        (await prisma.chapter.findFirstOrThrow({ where: { seriesId, slug: "chapter-1" } })).status,
      ).toBe("COMPLETED");
    } finally {
      process.env.KIRI_PLUGIN_SANDBOX = "off";
      resetEnvCache();
    }
  }, 120_000);
});

/* -------------------------------------------------------------------------- */
/* Retention                                                                  */
/* -------------------------------------------------------------------------- */

describe("capture retention", () => {
  async function age(url: string, days: number): Promise<void> {
    // updatedAt is @updatedAt; set it with raw SQL so Prisma does not bump it.
    await prisma.$executeRaw`UPDATE "captured_page" SET "updated_at" = ${new Date(Date.now() - days * DAY_MS)} WHERE "url" = ${url}`;
  }

  it("drops old and unused captures and keeps what a series still needs", async () => {
    const user = await createTestUser();
    const seriesId = await bindCapturedSeries(user);

    await capture(chapterUrl(2), chapterPage(1)); // pending chapter: kept
    await capture(chapterUrl(3), chapterPage(1)); // pending, but 31 days old: dropped
    await age(`${BASE}/series/velvet-harbor/c3/`, 31);
    await capture(`${BASE}/series/nobody-added/`, seriesPage("Nobody")); // unused, 8 days: dropped
    await age(`${BASE}/series/nobody-added/`, 8);
    await capture(`${BASE}/series/just-opened/`, seriesPage("Just Opened")); // unused, fresh: kept
    // The bound series page, 30 days old: still used, kept.
    await age(SERIES_URL, 30);
    cancelCaptureSyncs();

    const purged = await purgeCaptures();
    expect(purged).toEqual({ chapterCapturesDeleted: 1, seriesCapturesDeleted: 1 });
    const left = (await prisma.capturedPage.findMany({ select: { url: true } })).map((r) => r.url);
    expect(left.sort()).toEqual(
      [SERIES_URL, `${BASE}/series/just-opened/`, `${BASE}/series/velvet-harbor/c2/`].sort(),
    );

    // A chapter capture goes as soon as its chapter is complete, and a series
    // capture after 90 days whether used or not.
    await prisma.chapter.updateMany({
      where: { seriesId, slug: "chapter-2" },
      data: { status: "COMPLETED" },
    });
    await age(SERIES_URL, 91);
    const result = await runRetention();
    expect(result.error).toBeNull();
    expect(result).toMatchObject({ chapterCapturesDeleted: 1, seriesCapturesDeleted: 1 });
    expect(
      (await prisma.capturedPage.findMany({ select: { url: true } })).map((r) => r.url),
    ).toEqual([`${BASE}/series/just-opened/`]);
  }, 120_000);
});

/* -------------------------------------------------------------------------- */
/* Isolation, ordering and lifecycle                                          */
/* -------------------------------------------------------------------------- */

describe("what the instance-wide extension token may learn", () => {
  async function seedSource(
    user: SessionUser,
    title: string,
    visibility: "SHARED" | "PRIVATE",
    createdAt: Date,
  ) {
    const series = await prisma.series.create({
      data: { title, sortTitle: title.toLowerCase(), createdById: user.id, visibility, createdAt },
    });
    const source = await prisma.source.create({
      data: {
        seriesId: series.id,
        pluginId: PLUGIN_ID,
        normalizedUrl: SERIES_URL,
        status: "PENDING",
      },
    });
    return { seriesId: series.id, sourceId: source.id };
  }

  async function getPending(url: string) {
    const response = await pendingCapturesRoute(
      new NextRequest(`${ORIGIN}/api/plugins/captures/pending?url=${encodeURIComponent(url)}`, {
        headers: { authorization: `Bearer ${extensionToken()}` },
      }),
      routeContext({}),
    );
    return (await response.json()) as Record<string, unknown>;
  }

  it("syncs a PRIVATE series but never names it; names the oldest SHARED match", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const hidden = await seedSource(owner, "Secret Shelf", "PRIVATE", new Date("2026-01-01"));
    const shared = await seedSource(other, "Shared Copy", "SHARED", new Date("2026-02-01"));

    const both = await capture(SERIES_URL, seriesPage());
    expect(both.body).toEqual({ matched: "series", seriesTitle: "Shared Copy", queued: true });
    expect(pendingCaptureSyncs().sort()).toEqual([hidden.sourceId, shared.sourceId].sort());
    expect((await getPending(SERIES_URL))["seriesTitle"]).toBe("Shared Copy");

    await prisma.source.delete({ where: { id: shared.sourceId } });
    cancelCaptureSyncs();
    const onlyPrivate = await capture(SERIES_URL, seriesPage("Changed"));
    expect(onlyPrivate.body).toEqual({ matched: "series", queued: true });
    expect(pendingCaptureSyncs()).toEqual([hidden.sourceId]);
    expect(await getPending(SERIES_URL)).toMatchObject({
      matched: false,
      seriesId: null,
      seriesTitle: null,
      chapters: [],
    });
    cancelCaptureSyncs();
  });
});

describe("adult capture plugins", () => {
  it("are invisible to users without showAdult, in resolve and in configure", async () => {
    await prisma.plugin.update({ where: { id: PLUGIN_ID }, data: { adult: true } });
    await capture(SERIES_URL, seriesPage());
    const prude = await createTestUser({ showAdult: false });
    const adult = await createTestUser({ showAdult: true });

    expect(await resolve(prude, SERIES_URL)).toMatchObject({
      handled: false,
      needsCapture: false,
      pluginId: null,
      pluginName: null,
      title: null,
    });
    const seriesId = await seedSeries(prude);
    const refused = await configure(prude, seriesId, SERIES_URL);
    expect(refused.status).toBe(400);
    expect(await prisma.source.count()).toBe(0);

    // The answer cached for showAdult users is not the one prude got.
    expect(await resolve(adult, SERIES_URL)).toMatchObject({ handled: true, pluginId: PLUGIN_ID });
    expect((await resolve(prude, SERIES_URL)).handled).toBe(false);
  }, 60_000);
});

describe("POST /api/plugins/captures — token before body", () => {
  it("answers 401 to a missing or bad token whatever the body is", async () => {
    const oversized = "x".repeat(9 * 1024 * 1024);
    expect((await postCapture(oversized, null)).status).toBe(401);
    expect((await postCapture("{not json", "nope")).status).toBe(401);
    expect((await postCapture({ url: SERIES_URL, html: "x".repeat(5_000_001) }, null)).status).toBe(
      401,
    );
    expect((await postCapture({ url: 1 }, null)).status).toBe(401);
  });

  it("answers 413 to a body over 8 MiB with a good token", async () => {
    const body = JSON.stringify({ url: SERIES_URL, html: "x".repeat(9 * 1024 * 1024) });
    expect((await postCapture(body)).status).toBe(413);
    expect(await prisma.capturedPage.count()).toBe(0);
  });
});

describe("capture storage lifecycle", () => {
  it("re-seals an unchanged page stored under a retired APP_SECRET", async () => {
    const original = process.env.APP_SECRET;
    const originalPrevious = process.env.APP_SECRET_PREVIOUS;
    await capture(SERIES_URL, seriesPage());
    const before = await prisma.capturedPage.findFirstOrThrow({});
    try {
      process.env.APP_SECRET_PREVIOUS = original;
      process.env.APP_SECRET = "rotated-secret-rotated-secret-rotated-01";
      resetEnvCache();
      expect(isEncryptedWithCurrentKey(before.htmlEnc)).toBe(false);

      const again = await capture(SERIES_URL, seriesPage());
      expect(again.status).toBe(200);
      const after = await prisma.capturedPage.findFirstOrThrow({});
      expect(after.sha256).toBe(before.sha256);
      expect(isEncryptedWithCurrentKey(after.htmlEnc)).toBe(true);
      expect(openHtml(after.htmlEnc)).toBe(seriesPage());
    } finally {
      process.env.APP_SECRET = original;
      if (originalPrevious === undefined) delete process.env.APP_SECRET_PREVIOUS;
      else process.env.APP_SECRET_PREVIOUS = originalPrevious;
      resetEnvCache();
    }
  });

  it("deletes a plugin's captures when the plugin is uninstalled", async () => {
    await capture(SERIES_URL, seriesPage());
    await capture(chapterUrl(1), chapterPage(1));
    expect(await prisma.capturedPage.count()).toBe(2);
    try {
      await uninstallPlugin(PLUGIN_ID, null);
      expect(await prisma.capturedPage.count()).toBe(0);
    } finally {
      const dir = path.join(pluginsDir(), PLUGIN_ID);
      cpSync(CAPTURE_PLUGIN_DIR, dir, { recursive: true });
      await linkSdk(dir);
      await scanPlugins();
    }
  }, 60_000);
});

describe("queueFollowUpSync", () => {
  async function seedBound() {
    const user = await createTestUser();
    const seriesId = await seedSeries(user);
    const source = await prisma.source.create({
      data: { seriesId, pluginId: PLUGIN_ID, normalizedUrl: SERIES_URL, status: "READY" },
    });
    return { seriesId, sourceId: source.id, pluginId: PLUGIN_ID };
  }

  async function settle(): Promise<void> {
    // Fake RUNNING/QUEUED rows from these tests must not reach the runner.
    await prisma.job.updateMany({
      where: { status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    await drain();
  }

  it("is queued past a RUNNING sync and a QUEUED verify, exactly once under a race", async () => {
    const target = await seedBound();
    await prisma.job.create({
      data: {
        ...target,
        kind: "SOURCE_SYNC",
        status: "RUNNING",
        startedAt: new Date(),
        heartbeatAt: new Date(),
      },
    });
    await prisma.job.create({ data: { ...target, kind: "SOURCE_VERIFY", status: "QUEUED" } });
    stopJobRunner();
    try {
      const results = await Promise.all([queueFollowUpSync(target), queueFollowUpSync(target)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(
        await prisma.job.count({
          where: { sourceId: target.sourceId, kind: "SOURCE_SYNC", status: "QUEUED" },
        }),
      ).toBe(1);
      // An already-queued sync supersedes another.
      expect(await queueFollowUpSync(target)).toBe(false);
    } finally {
      await settle();
    }
  });

  it("queues nothing for a source that is gone or whose plugin is not ENABLED", async () => {
    const target = await seedBound();
    await prisma.plugin.update({ where: { id: PLUGIN_ID }, data: { status: "DISABLED" } });
    expect(await queueFollowUpSync(target)).toBe(false);
    await prisma.plugin.update({ where: { id: PLUGIN_ID }, data: { status: "ENABLED" } });
    await prisma.source.delete({ where: { id: target.sourceId } });
    expect(await queueFollowUpSync(target)).toBe(false);
    expect(await prisma.job.count()).toBe(0);
  });
});

describe("the Browser Bridge host list", () => {
  it("gives a capture host to the capture plugin even when a cookie plugin sorts first", async () => {
    await prisma.plugin.create({
      data: {
        id: "aaa-cookie",
        name: "Cookie First",
        version: "1.0.0",
        sdkRange: "^2.0.0-alpha.0",
        entry: "./src/index.mjs",
        dir: "/nowhere",
        hosts: ["www.capture.test", "cookies.example"],
        capabilities: ["network", "cookie"],
        descriptorHash: "x",
      },
    });
    const hosts = await extensionHosts();
    expect(hosts.find((entry) => entry.host === "www.capture.test")).toMatchObject({
      pluginId: PLUGIN_ID,
      cookie: false,
      capture: { pages: expect.any(Array) },
    });
    expect(hosts.find((entry) => entry.host === "cookies.example")).toMatchObject({
      pluginId: "aaa-cookie",
      cookie: true,
      capture: null,
    });
  });
});

describe("SourceView.capture for a viewer who cannot edit", () => {
  it("keeps the awaiting links and hides capture activity", async () => {
    const owner = await createTestUser();
    const seriesId = await bindCapturedSeries(owner);
    await capture(chapterUrl(1), chapterPage(1));

    const editorView = await sourceView(owner, seriesId);
    expect(editorView.capture).toMatchObject({ capturedPendingCount: 1, syncScheduled: true });
    expect(editorView.capture?.seriesCapturedAt).not.toBeNull();

    const reader = await createTestUser();
    const readerView = await sourceView(reader, seriesId);
    expect(readerView.capture).toMatchObject({
      seriesUrl: SERIES_URL,
      seriesCapturedAt: null,
      capturedPendingCount: 0,
      syncScheduled: false,
      awaitingCount: 2,
    });
    expect(readerView.capture?.awaiting.map((item) => item.url)).toEqual([
      chapterUrl(2),
      chapterUrl(3),
    ]);
    cancelCaptureSyncs();
  }, 120_000);
});
