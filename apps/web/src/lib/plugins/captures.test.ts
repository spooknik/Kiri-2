/**
 * The database-free parts of `captures.ts`: sealing captured HTML, and the
 * debounce that turns a click-through of ten chapters into one sync. The
 * database paths (ingest, matching, run directories, retention) are covered
 * by `captures.int.test.ts`.
 */
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const enqueueJob = vi.fn();
const triggerJobProcessing = vi.fn();
const findSource = vi.fn();

vi.mock("@/lib/jobs/queue", () => ({ enqueueJob: (...args: unknown[]) => enqueueJob(...args) }));
vi.mock("@/lib/jobs/runner", () => ({
  triggerJobProcessing: () => triggerJobProcessing(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { source: { findUnique: (...args: unknown[]) => findSource(...args) } },
}));

const { ApiError } = await import("@/lib/api");
const { encryptBytes } = await import("@/lib/crypto");
const {
  CAPTURE_SYNC_DEBOUNCE_MS,
  CAPTURE_SYNC_MAX_WAIT_MS,
  cancelCaptureSyncs,
  flushCaptureSyncs,
  openHtml,
  pendingCaptureSyncs,
  scheduleCaptureSync,
  sealHtml,
  sha256OfHtml,
} = await import("@/lib/plugins/captures");

describe("sealHtml / openHtml", () => {
  it("round-trips a page, unicode included", () => {
    const html = "<!DOCTYPE html><title>ネズミ捕り</title>" + "x".repeat(10_000);
    const sealed = sealHtml(html);
    expect(openHtml(sealed)).toBe(html);
    // Compressed, then encrypted: no plaintext, and smaller than the page.
    expect(Buffer.from(sealed).includes(Buffer.from("ネズミ捕り"))).toBe(false);
    expect(sealed.byteLength).toBeLessThan(html.length);
  });

  it("returns null for a tampered envelope or a gzip bomb", () => {
    const sealed = Buffer.from(sealHtml("<p>hi</p>"));
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] ?? 0) ^ 0xff;
    expect(openHtml(sealed)).toBeNull();
    // 11 MB of zeros compresses to almost nothing; the SDK would refuse it anyway.
    const bomb = encryptBytes(gzipSync(Buffer.alloc(11 * 1024 * 1024)));
    expect(openHtml(bomb)).toBeNull();
  });

  it("hashes the UTF-8 text", () => {
    expect(sha256OfHtml("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("scheduleCaptureSync", () => {
  const target = { seriesId: "series-1", sourceId: "source-1", pluginId: "mangago" };

  beforeEach(() => {
    vi.useFakeTimers();
    enqueueJob.mockReset().mockResolvedValue({ id: "job-1" });
    triggerJobProcessing.mockReset();
    findSource.mockReset().mockResolvedValue({
      seriesId: "series-1",
      pluginId: "mangago",
      normalizedUrl: "https://www.mangago.me/read-manga/x/",
      plugin: { status: "ENABLED" },
    });
  });

  afterEach(() => {
    cancelCaptureSyncs();
    vi.useRealTimers();
  });

  it("queues one sync for a burst of captures, after the quiet period", async () => {
    for (let index = 0; index < 10; index += 1) {
      scheduleCaptureSync(target);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(enqueueJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CAPTURE_SYNC_DEBOUNCE_MS);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect(enqueueJob.mock.calls[0]?.[0]).toMatchObject({
      kind: "SOURCE_SYNC",
      sourceId: "source-1",
      config: { seriesId: "series-1", sourceId: "source-1", kind: "sync", autoSync: true },
    });
    expect(triggerJobProcessing).toHaveBeenCalled();
    expect(pendingCaptureSyncs()).toEqual([]);
  });

  it("never waits longer than the cap after the first capture", async () => {
    const start = Date.now();
    scheduleCaptureSync(target, start);
    // Keep clicking faster than the debounce: the quiet period never comes.
    const step = Math.floor(CAPTURE_SYNC_DEBOUNCE_MS / 2);
    for (let elapsed = step; elapsed < CAPTURE_SYNC_MAX_WAIT_MS; elapsed += step) {
      await vi.advanceTimersByTimeAsync(step);
      scheduleCaptureSync(target, start + elapsed);
    }
    await vi.advanceTimersByTimeAsync(step);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it("keeps sources apart", async () => {
    scheduleCaptureSync(target);
    scheduleCaptureSync({ ...target, sourceId: "source-2" });
    expect(pendingCaptureSyncs().sort()).toEqual(["source-1", "source-2"]);
    expect(await flushCaptureSyncs()).toBe(2);
  });

  it("is fine with a 409: a sync is already queued or running", async () => {
    enqueueJob.mockRejectedValueOnce(new ApiError(409, "CONFLICT", "busy"));
    scheduleCaptureSync(target);
    expect(await flushCaptureSyncs()).toBe(0);
    expect(triggerJobProcessing).toHaveBeenCalled();
  });

  it("queues nothing for a source that is gone or whose plugin is disabled", async () => {
    findSource.mockResolvedValueOnce(null);
    scheduleCaptureSync(target);
    expect(await flushCaptureSyncs()).toBe(0);
    findSource.mockResolvedValueOnce({
      seriesId: "series-1",
      pluginId: "mangago",
      normalizedUrl: "https://www.mangago.me/read-manga/x/",
      plugin: { status: "DISABLED" },
    });
    scheduleCaptureSync(target);
    expect(await flushCaptureSyncs()).toBe(0);
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});
