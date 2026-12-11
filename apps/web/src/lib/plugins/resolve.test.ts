/**
 * URL resolution without a database or a real plugin: `spawnPlugin` and the
 * registry are mocked, so what is under test is the bit that keeps a route any
 * member can POST from forking the box — the process-wide semaphore — plus the
 * cache key that stops `?i=1`, `?i=2`, … buying a process per request.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/plugins/process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugins/process")>()),
  spawnPlugin: vi.fn(),
}));
vi.mock("@/lib/plugins/registry", () => ({ findPluginsForHost: vi.fn() }));
// No database: a capture plugin's run directory is written empty.
vi.mock("@/lib/plugins/captures", () => ({
  writeCaptureDir: vi.fn(async (dir: string) => ({ dir, entries: new Map() })),
}));

import { ApiError } from "@/lib/api";
import { resetEnvCache } from "@/lib/env";
import { spawnPlugin } from "@/lib/plugins/process";
import { findPluginsForHost, type LoadedPlugin } from "@/lib/plugins/registry";
import {
  clearResolveCache,
  evictResolveCache,
  resetResolveGate,
  resolveCacheKey,
  resolveGateState,
  resolveUrl,
  RESOLVE_QUEUE_LIMIT,
} from "./resolve";

const spawnMock = vi.mocked(spawnPlugin);
const findMock = vi.mocked(findPluginsForHost);

let dataRoot: string;

const ADULT = { showAdult: true };
const SAFE = { showAdult: false };

/** A plugin the registry can hand back; only these four fields are read. */
function fakePlugin(
  id: string,
  extra: { adult?: boolean; descriptor?: Record<string, unknown> } = {},
): LoadedPlugin {
  return {
    row: { id, name: id, adult: extra.adult ?? false },
    descriptor: { id, name: id, capabilities: ["network"], ...extra.descriptor },
    dir: path.join(dataRoot, "plugins", id),
    entryPath: path.join(dataRoot, "plugins", id, "index.mjs"),
  } as unknown as LoadedPlugin;
}

/** A spawn result that declines the URL. */
function declined(): Awaited<ReturnType<typeof spawnPlugin>> {
  return { result: null, error: null } as unknown as Awaited<ReturnType<typeof spawnPlugin>>;
}

/** A spawn result that handles the URL. */
function handled(normalizedUrl: string): Awaited<ReturnType<typeof spawnPlugin>> {
  return {
    result: { handled: true, normalizedUrl, title: "T" },
    error: null,
  } as unknown as Awaited<ReturnType<typeof spawnPlugin>>;
}

/** A spawn result that asks for the page to be captured first. */
function needsCapture(details?: unknown): Awaited<ReturnType<typeof spawnPlugin>> {
  return {
    result: null,
    error: {
      code: "NEEDS_CAPTURE",
      message: "open it",
      retryable: false,
      ...(details === undefined ? {} : { details }),
    },
  } as unknown as Awaited<ReturnType<typeof spawnPlugin>>;
}

const CAPTURE_DESCRIPTOR = {
  capabilities: ["network", "capture"],
  capture: {
    hosts: ["www.cap.test", "cap.test"],
    pages: [{ kind: "series", pattern: "^/s/[^/]+/$" }],
    normalize: { canonicalHost: "www.cap.test", trailingSlash: "add", stripQuery: true },
    fetchHosts: [],
  },
};

beforeAll(() => {
  dataRoot = mkdtempSync(path.join(tmpdir(), "kiri-resolve-"));
  process.env.DATA_ROOT = dataRoot;
  resetEnvCache();
});

afterAll(() => {
  rmSync(dataRoot, { recursive: true, force: true });
  delete process.env.DATA_ROOT;
  resetEnvCache();
});

beforeEach(() => {
  clearResolveCache();
  resetResolveGate();
  spawnMock.mockReset();
  findMock.mockReset();
});

afterEach(() => {
  resetResolveGate();
});

describe("resolveCacheKey", () => {
  it("drops the query string and fragment", () => {
    expect(resolveCacheKey("https://site.test/manga/x?i=1#frag")).toBe(
      "https://site.test/manga/x?i=1",
    );
    expect(resolveCacheKey("  https://site.test/manga/x?b=2&a=1  ")).toBe(
      "https://site.test/manga/x?a=1&b=2",
    );
  });

  it("leaves an unparseable string alone", () => {
    expect(resolveCacheKey("  not a url  ")).toBe("not a url");
  });
});

describe("resolveUrl caching", () => {
  it("asks a plugin once for URLs that differ only in query order or fragment", async () => {
    findMock.mockResolvedValue([fakePlugin("one")]);
    spawnMock.mockResolvedValue(declined());

    await resolveUrl("https://site.test/manga/x?a=1&b=2", SAFE);
    await resolveUrl("https://site.test/manga/x?b=2&a=1", SAFE);
    await resolveUrl("https://site.test/manga/x?a=1&b=2#top", SAFE);

    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("treats different query values as different series", async () => {
    findMock.mockResolvedValue([fakePlugin("one")]);
    spawnMock.mockResolvedValue(declined());

    await resolveUrl("https://site.test/read.php?id=1", SAFE);
    await resolveUrl("https://site.test/read.php?id=2", SAFE);

    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("passes the plugin the URL exactly as it was given", async () => {
    findMock.mockResolvedValue([fakePlugin("one")]);
    spawnMock.mockResolvedValue(declined());

    await resolveUrl("https://site.test/manga/x?chapter=7", SAFE);

    expect(spawnMock.mock.calls[0]?.[0]).toMatchObject({
      args: ["https://site.test/manga/x?chapter=7"],
    });
  });
});

describe("resolveUrl and adult plugins", () => {
  it("never asks an adult plugin for a user without showAdult", async () => {
    findMock.mockResolvedValue([fakePlugin("lewd", { adult: true })]);
    spawnMock.mockResolvedValue(handled("https://site.test/s/x/"));

    const safe = await resolveUrl("https://site.test/s/x/", SAFE);
    expect(safe).toMatchObject({ handled: false, pluginId: null, title: null });
    expect(spawnMock).not.toHaveBeenCalled();

    const adult = await resolveUrl("https://site.test/s/x/", ADULT);
    expect(adult).toMatchObject({ handled: true, pluginId: "lewd" });
  });

  it("keeps the two audiences' cached answers apart", async () => {
    findMock.mockResolvedValue([fakePlugin("lewd", { adult: true }), fakePlugin("plain")]);
    spawnMock.mockImplementation(async (options) =>
      options.plugin.id === "lewd" ? handled("https://site.test/s/x/") : declined(),
    );

    expect((await resolveUrl("https://site.test/s/x/", ADULT)).pluginId).toBe("lewd");
    // Cached for showAdult users only: a showAdult:false user gets a fresh,
    // adult-free answer rather than the cached one.
    expect((await resolveUrl("https://site.test/s/x/", SAFE)).handled).toBe(false);
    expect((await resolveUrl("https://site.test/s/x/", ADULT)).pluginId).toBe("lewd");
    // The first resolve asks both plugins concurrently, so their spawn order
    // is not fixed; the second (SAFE) resolve asks only "plain"; the third is
    // served from the cache.
    const ids = spawnMock.mock.calls.map((call) => call[0].plugin.id);
    expect(ids).toHaveLength(3);
    expect(ids.slice(0, 2).sort()).toEqual(["lewd", "plain"]);
    expect(ids[2]).toBe("plain");
  });

  it("evicts by URL across both partitions", async () => {
    findMock.mockResolvedValue([fakePlugin("plain")]);
    spawnMock.mockResolvedValue(declined());
    await resolveUrl("https://site.test/s/x/", ADULT);
    await resolveUrl("https://site.test/s/x/", SAFE);
    expect(evictResolveCache((key) => key === "https://site.test/s/x/")).toBe(2);
  });
});

describe("resolveUrl and capture plugins", () => {
  it("never caches a NEEDS_CAPTURE answer: two calls, two processes", async () => {
    findMock.mockResolvedValue([fakePlugin("cap", { descriptor: CAPTURE_DESCRIPTOR })]);
    spawnMock.mockResolvedValue(needsCapture());

    const first = await resolveUrl("https://cap.test/s/x", SAFE);
    const second = await resolveUrl("https://cap.test/s/x", SAFE);

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({
      handled: false,
      needsCapture: true,
      pluginId: "cap",
      captureUrl: "https://www.cap.test/s/x/",
      captureKind: "series",
    });
    expect(second).toEqual(first);
  });

  it("takes the plugin's details.url only when it is a page on a capture host", async () => {
    findMock.mockResolvedValue([fakePlugin("cap", { descriptor: CAPTURE_DESCRIPTOR })]);

    spawnMock.mockResolvedValueOnce(
      needsCapture({ url: "https://cap.test/s/other?x=1", kind: "series" }),
    );
    expect(await resolveUrl("https://cap.test/s/x/", SAFE)).toMatchObject({
      captureUrl: "https://www.cap.test/s/other/",
      captureKind: "series",
    });

    spawnMock.mockResolvedValueOnce(
      needsCapture({ url: "https://evil.example/phish", kind: "chapter" }),
    );
    expect(await resolveUrl("https://cap.test/s/x/", SAFE)).toMatchObject({
      captureUrl: "https://www.cap.test/s/x/",
      captureKind: "series",
    });
  });
});

describe("resolve semaphore", () => {
  it("never runs more plugin processes than the limit, whatever is asked of it", async () => {
    const { limit } = resolveGateState();
    let inFlight = 0;
    let peak = 0;
    spawnMock.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return declined();
    });
    // Three candidates per call, four calls: twelve processes if unbounded.
    findMock.mockResolvedValue([fakePlugin("a"), fakePlugin("b"), fakePlugin("c")]);

    await Promise.all([1, 2, 3, 4].map((n) => resolveUrl(`https://site.test/${n}`, SAFE)));

    expect(spawnMock).toHaveBeenCalledTimes(12);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(limit);
    expect(resolveGateState()).toMatchObject({ active: 0, waiting: 0 });
  });

  it("sheds load with a 503 once the queue is full", async () => {
    const { limit } = resolveGateState();
    let start = (): void => {};
    const held = new Promise<void>((resolve) => {
      start = resolve;
    });
    spawnMock.mockImplementation(async () => {
      await held;
      return declined();
    });
    findMock.mockResolvedValue([fakePlugin("only")]);

    // `limit` running plus RESOLVE_QUEUE_LIMIT waiting is the ceiling; one more
    // caller is refused rather than parked.
    const total = limit + RESOLVE_QUEUE_LIMIT + 1;
    const outcomes = Array.from({ length: total }, (_, index) =>
      resolveUrl(`https://site.test/q/${index}`, SAFE).then(
        () => null,
        (error: unknown) => error,
      ),
    );
    // A macrotask drains the microtask queue: every caller has reached the gate.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolveGateState()).toMatchObject({ active: limit, waiting: RESOLVE_QUEUE_LIMIT });

    start();
    const errors = (await Promise.all(outcomes)).filter((entry): entry is ApiError =>
      Boolean(entry),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ApiError);
    expect(errors[0]?.status).toBe(503);
    expect(errors[0]?.message).toMatch(/try again shortly/i);
    expect(resolveGateState()).toMatchObject({ active: 0, waiting: 0 });
  });
});
