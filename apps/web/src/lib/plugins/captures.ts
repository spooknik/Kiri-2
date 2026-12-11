/**
 * Capture mode, server side: pages the user opened in their own browser,
 * forwarded by the Browser Bridge extension, stored per plugin and handed to
 * that plugin's runs (docs/CAPTURE-MODE.md §12, docs/PLUGINS.md §12).
 *
 * The pieces, in the order a page travels:
 *   1. **Ingest** ({@link ingestCapture}) — the page's URL picks the capture
 *      plugin (host) and the page kind (`capture.pages`); the URL is
 *      normalised into its capture key; Cloudflare challenge pages are
 *      refused so one never overwrites a good capture; the HTML is gzipped,
 *      encrypted like a cookie and upserted on `(pluginId, url)`, skipping the
 *      write when its sha256 is unchanged; a per-plugin byte cap applies.
 *   2. **Matching** — a series page against `Source.normalizedUrl`, a chapter
 *      page against `Chapter.sourceUrl` of that plugin's series. Both sides are
 *      normalised (Mangago stores `…/pg-1/` chapter URLs, captures arrive as
 *      `…/pg-7/`).
 *   3. **Debounced sync** — clicking through ten chapters makes one sync: a
 *      per-source timer on `globalThis` (route bundles get their own module
 *      instances) queues the sync ~10 s after the last page, at most 2 min
 *      after the first. A 409 (a sync is already queued or running) is fine:
 *      a queued sync reads the captures when it starts, and a running one
 *      checks for newer captures when it ends ({@link needsFollowUpSync}).
 *   4. **Runs** — {@link writeCaptureDir} writes the relevant captures (the
 *      series page and the pending chapters') into a per-run directory as
 *      `index.json` + `.html` files, the layout the SDK's `CaptureStore` reads.
 *   5. **Retention** ({@link purgeCaptures}) — a chapter capture goes once
 *      its chapter is complete and after 30 days regardless; a series capture
 *      after 90 days, or after a grace week when no series uses it.
 *
 * Captured HTML is attacker-influenced input. Kiri never renders it; only the
 * plugin parses it, in its sandbox, from a directory it may only read.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api";
import {
  MAX_CAPTURE_HTML_LENGTH,
  SOURCE_CAPTURE_AWAITING_LIMIT,
  type ExtensionPendingCapturesResponse,
  type SourceCaptureView,
} from "@/lib/contracts/plugins";
import { decryptBytes, encryptBytes, isEncryptedWithCurrentKey } from "@/lib/crypto";
import { enqueueJob } from "@/lib/jobs/queue";
import { triggerJobProcessing } from "@/lib/jobs/runner";
import {
  CAPTURE_LIMITS,
  captureHostnameOf,
  captureKeyFor,
  looksLikeChallengeHtml,
  matchCapturePage,
  normalizeCaptureUrl,
  readCaptureConfig,
  type CaptureConfig,
  type CapturePageKind,
} from "@/lib/plugins/capture-url";
import { toBytes } from "@/lib/plugins/credentials";
import { prisma } from "@/lib/prisma";

/* -------------------------------------------------------------------------- */
/* Limits and timings                                                         */
/* -------------------------------------------------------------------------- */

/** Stored HTML per plugin (UTF-8 bytes before compression). Over it: 507. */
export const CAPTURE_PLUGIN_BYTE_CAP = 200 * 1024 * 1024;
/** Quiet time after the last capture before its sync is queued. */
export const CAPTURE_SYNC_DEBOUNCE_MS = 10_000;
/** …but never later than this after the first one. */
export const CAPTURE_SYNC_MAX_WAIT_MS = 120_000;
/** Chapter captures are dropped after this long, completed or not. */
export const CHAPTER_CAPTURE_MAX_AGE_DAYS = 30;
/** Series captures are dropped after this long. */
export const SERIES_CAPTURE_MAX_AGE_DAYS = 90;
/** A series capture no series uses is kept this long (the user may add it next). */
export const UNUSED_SERIES_CAPTURE_GRACE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
/** `url IN (…)` lists are chunked so a long backlog never builds a huge query. */
const KEY_CHUNK = 500;
/** Captures decrypted at a time while writing a run directory. */
const WRITE_BATCH = 20;

/* -------------------------------------------------------------------------- */
/* Sealing                                                                    */
/* -------------------------------------------------------------------------- */

/** gzip, then the same AES-256-GCM envelope as `cookieEnc`. */
export function sealHtml(html: string): Uint8Array<ArrayBuffer> {
  return toBytes(encryptBytes(gzipSync(Buffer.from(html, "utf8"))));
}

/** The HTML back, or null when the envelope or the gzip stream is unreadable. */
export function openHtml(sealed: Uint8Array | Buffer): string | null {
  const gz = decryptBytes(sealed);
  if (gz === null) return null;
  try {
    return gunzipSync(gz, { maxOutputLength: CAPTURE_LIMITS.maxPageBytes }).toString("utf8");
  } catch {
    return null;
  }
}

export function sha256OfHtml(html: string): string {
  return createHash("sha256").update(html, "utf8").digest("hex");
}

/* -------------------------------------------------------------------------- */
/* Plugins                                                                    */
/* -------------------------------------------------------------------------- */

export interface CapturePlugin {
  id: string;
  name: string;
  config: CaptureConfig;
}

/** A plugin row as a capture plugin, or null when it has no (valid) block. */
export function capturePluginOf(row: {
  id: string;
  name: string;
  captureConfig: unknown;
}): CapturePlugin | null {
  const config = readCaptureConfig(row.captureConfig);
  return config ? { id: row.id, name: row.name, config } : null;
}

/** The ENABLED capture plugin whose `capture.hosts` lists this exact host. */
export async function capturePluginForHost(hostname: string): Promise<CapturePlugin | null> {
  const rows = await prisma.plugin.findMany({
    where: { status: "ENABLED", NOT: { captureConfig: { equals: Prisma.DbNull } } },
    orderBy: { id: "asc" },
    select: { id: true, name: true, captureConfig: true },
  });
  for (const row of rows) {
    const plugin = capturePluginOf(row);
    if (plugin?.config.hosts.includes(hostname)) return plugin;
  }
  return null;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Matching                                                                   */
/* -------------------------------------------------------------------------- */

export interface CaptureMatchTarget {
  sourceId: string;
  seriesId: string;
  seriesTitle: string;
  /**
   * The series is SHARED. The extension token is instance-wide, not a user, so
   * only a shared series may be named or listed in an answer to it; a PRIVATE
   * one (creator-only, admins included) is synced but never revealed.
   */
  shared: boolean;
  /** The source can be synced (it has a URL). */
  syncable: boolean;
}

/** The first SHARED target, the only kind an extension answer may describe. */
export function firstSharedTarget(
  targets: readonly CaptureMatchTarget[],
): CaptureMatchTarget | null {
  return targets.find((target) => target.shared) ?? null;
}

/**
 * The sources a captured page belongs to: by `Source.normalizedUrl` for a
 * series page, by `Chapter.sourceUrl` for a chapter page — always within the
 * plugin's own sources, and with both sides normalised. Oldest series first,
 * so "the" match an answer names is stable.
 */
export async function matchCapture(
  plugin: CapturePlugin,
  key: string,
  kind: CapturePageKind,
): Promise<CaptureMatchTarget[]> {
  const targets = new Map<string, CaptureMatchTarget>();
  if (kind === "series") {
    const sources = await prisma.source.findMany({
      where: { pluginId: plugin.id, normalizedUrl: { not: null } },
      orderBy: [{ series: { createdAt: "asc" } }, { id: "asc" }],
      select: {
        id: true,
        seriesId: true,
        normalizedUrl: true,
        series: { select: { title: true, visibility: true } },
      },
    });
    for (const source of sources) {
      if (!source.normalizedUrl || captureKeyFor(source.normalizedUrl, plugin.config) !== key) {
        continue;
      }
      targets.set(source.id, {
        sourceId: source.id,
        seriesId: source.seriesId,
        seriesTitle: source.series.title,
        shared: source.series.visibility === "SHARED",
        syncable: true,
      });
    }
    return [...targets.values()];
  }

  const chapters = await prisma.chapter.findMany({
    where: { sourceUrl: { not: null }, series: { source: { is: { pluginId: plugin.id } } } },
    orderBy: [{ series: { createdAt: "asc" } }, { seriesId: "asc" }, { sortIndex: "asc" }],
    select: {
      sourceUrl: true,
      seriesId: true,
      series: {
        select: {
          title: true,
          visibility: true,
          source: { select: { id: true, normalizedUrl: true } },
        },
      },
    },
  });
  for (const chapter of chapters) {
    const source = chapter.series.source;
    if (!source || !chapter.sourceUrl) continue;
    if (captureKeyFor(chapter.sourceUrl, plugin.config) !== key) continue;
    if (targets.has(source.id)) continue;
    targets.set(source.id, {
      sourceId: source.id,
      seriesId: chapter.seriesId,
      seriesTitle: chapter.series.title,
      shared: chapter.series.visibility === "SHARED",
      syncable: source.normalizedUrl !== null,
    });
  }
  return [...targets.values()];
}

/* -------------------------------------------------------------------------- */
/* Debounced sync                                                             */
/* -------------------------------------------------------------------------- */

interface PendingCaptureSync {
  timer: NodeJS.Timeout;
  firstAt: number;
  seriesId: string;
  sourceId: string;
  pluginId: string;
}

// On globalThis: the ingest route and the job runner may live in different
// module instances (Next bundles per route), and one debounce must cover both.
const DEBOUNCE_KEY = Symbol.for("kiri.plugins.captureSyncDebounce");

function pendingSyncs(): Map<string, PendingCaptureSync> {
  const holder = globalThis as unknown as Record<symbol, Map<string, PendingCaptureSync>>;
  return (holder[DEBOUNCE_KEY] ??= new Map());
}

/**
 * Queue an automatic sync of `sourceId` once captures stop arriving for
 * {@link CAPTURE_SYNC_DEBOUNCE_MS} (never later than
 * {@link CAPTURE_SYNC_MAX_WAIT_MS} after the first).
 */
export function scheduleCaptureSync(
  target: { seriesId: string; sourceId: string; pluginId: string },
  now: number = Date.now(),
): void {
  const pending = pendingSyncs();
  const existing = pending.get(target.sourceId);
  if (existing) clearTimeout(existing.timer);
  const firstAt = existing?.firstAt ?? now;
  const delay = Math.max(
    0,
    Math.min(CAPTURE_SYNC_DEBOUNCE_MS, firstAt + CAPTURE_SYNC_MAX_WAIT_MS - now),
  );
  const timer = setTimeout(() => void fireCaptureSync(target.sourceId), delay);
  timer.unref?.();
  pending.set(target.sourceId, { ...target, timer, firstAt });
}

/** Sources with a capture-triggered sync waiting on its timer. */
export function pendingCaptureSyncs(): string[] {
  return [...pendingSyncs().keys()];
}

/** True when a debounced capture-triggered sync timer is armed for `sourceId`. */
export function hasPendingCaptureSync(sourceId: string): boolean {
  return pendingSyncs().has(sourceId);
}

/** Drop a waiting capture-sync timer for one source (e.g. a follow-up job took over). */
export function cancelCaptureSyncFor(sourceId: string): void {
  const pending = pendingSyncs();
  const existing = pending.get(sourceId);
  if (!existing) return;
  clearTimeout(existing.timer);
  pending.delete(sourceId);
}

async function fireCaptureSync(sourceId: string, trigger = true): Promise<boolean> {
  const pending = pendingSyncs();
  const entry = pending.get(sourceId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(sourceId);
  try {
    const source = await prisma.source.findUnique({
      where: { id: sourceId },
      select: {
        seriesId: true,
        pluginId: true,
        normalizedUrl: true,
        plugin: { select: { status: true } },
      },
    });
    if (!source?.pluginId || !source.normalizedUrl || source.plugin?.status !== "ENABLED") {
      return false;
    }
    // Same job enqueueAutoSync (source.ts) creates; built here because
    // source.ts depends on resolve.ts, which depends on this module.
    await enqueueJob({
      kind: "SOURCE_SYNC",
      seriesId: source.seriesId,
      sourceId,
      pluginId: source.pluginId,
      config: { seriesId: source.seriesId, sourceId, kind: "sync", autoSync: true },
    });
    return true;
  } catch (error) {
    // 409: a sync is already queued (it will read the new capture when it
    // starts) or running (it re-checks for newer captures when it ends).
    if (!(error instanceof ApiError && error.status === 409)) {
      console.error(`[captures] could not queue a sync for source ${sourceId}`, error);
    }
    return false;
  } finally {
    if (trigger) triggerJobProcessing();
  }
}

/**
 * Fire every waiting capture sync now. Returns how many were queued. Graceful
 * shutdown passes `trigger: false`: the jobs are written as QUEUED rows for
 * the next start to pick up, without waking a runner that is stopping.
 */
export async function flushCaptureSyncs(options: { trigger?: boolean } = {}): Promise<number> {
  let queued = 0;
  for (const sourceId of [...pendingSyncs().keys()]) {
    if (await fireCaptureSync(sourceId, options.trigger ?? true)) queued += 1;
  }
  return queued;
}

/** Drop every waiting capture sync without queueing anything (tests). */
export function cancelCaptureSyncs(): void {
  const pending = pendingSyncs();
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
}

/* -------------------------------------------------------------------------- */
/* Ingest                                                                     */
/* -------------------------------------------------------------------------- */

export interface CaptureIngestInput {
  url: string;
  html: string;
  /** ISO 8601 from the extension; clamped to now, defaults to now. */
  capturedAt?: string | undefined;
}

export type CaptureIngestFailure =
  "unknown-host" | "not-a-capture-page" | "challenge" | "too-large" | "storage-full";

export type CaptureIngestResult =
  | { ok: false; reason: CaptureIngestFailure }
  | {
      ok: true;
      plugin: CapturePlugin;
      /** The capture key the page was stored under. */
      url: string;
      kind: CapturePageKind;
      /** False when an identical page was already stored. */
      stored: boolean;
      matched: CapturePageKind | null;
      seriesTitle: string | null;
      queued: boolean;
    };

function clampCapturedAt(raw: string | undefined, now: Date): Date {
  const parsed = raw === undefined ? Number.NaN : Date.parse(raw);
  if (!Number.isFinite(parsed)) return now;
  return new Date(Math.min(parsed, now.getTime()));
}

/** Total stored bytes for a plugin, not counting the page about to be replaced. */
async function storedBytes(pluginId: string, exceptUrl: string): Promise<number> {
  const sum = await prisma.capturedPage.aggregate({
    where: { pluginId, NOT: { url: exceptUrl } },
    _sum: { bytes: true },
  });
  return sum._sum.bytes ?? 0;
}

/**
 * Store one page from the extension and queue the sync it unblocks. The caller
 * (the route) has already checked the token, the rate limit and the body size.
 */
export async function ingestCapture(
  input: CaptureIngestInput,
  now: Date = new Date(),
): Promise<CaptureIngestResult> {
  const hostname = captureHostnameOf(input.url);
  if (hostname === null) return { ok: false, reason: "unknown-host" };
  const plugin = await capturePluginForHost(hostname);
  if (!plugin) return { ok: false, reason: "unknown-host" };

  const key = normalizeCaptureUrl(input.url, plugin.config.normalize);
  const kind =
    key === null
      ? null
      : (matchCapturePage(input.url, plugin.config.pages) ??
        matchCapturePage(key, plugin.config.pages));
  if (key === null || kind === null) return { ok: false, reason: "not-a-capture-page" };

  const bytes = Buffer.byteLength(input.html, "utf8");
  if (bytes > MAX_CAPTURE_HTML_LENGTH) return { ok: false, reason: "too-large" };
  if (looksLikeChallengeHtml(input.html)) return { ok: false, reason: "challenge" };

  const sha256 = sha256OfHtml(input.html);
  const existing = await prisma.capturedPage.findUnique({
    where: { pluginId_url: { pluginId: plugin.id, url: key } },
    select: { sha256: true, htmlEnc: true },
  });
  // Same page, but sealed under a retired APP_SECRET (or unreadable): no run
  // could use it, so this copy replaces it.
  const unchanged =
    existing !== null &&
    existing.sha256 === sha256 &&
    isEncryptedWithCurrentKey(existing.htmlEnc) &&
    openHtml(existing.htmlEnc) !== null;

  let stored = false;
  if (!unchanged) {
    if ((await storedBytes(plugin.id, key)) + bytes > CAPTURE_PLUGIN_BYTE_CAP) {
      return { ok: false, reason: "storage-full" };
    }
    const capturedAt = clampCapturedAt(input.capturedAt, now);
    const htmlEnc = sealHtml(input.html);
    await prisma.capturedPage.upsert({
      where: { pluginId_url: { pluginId: plugin.id, url: key } },
      create: { pluginId: plugin.id, url: key, kind, htmlEnc, sha256, bytes, capturedAt },
      update: { kind, htmlEnc, sha256, bytes, capturedAt },
    });
    stored = true;
  }

  const targets = await matchCapture(plugin, key, kind);
  let queued = false;
  for (const target of targets) {
    if (!target.syncable) continue;
    scheduleCaptureSync({
      seriesId: target.seriesId,
      sourceId: target.sourceId,
      pluginId: plugin.id,
    });
    queued = true;
  }
  if (kind === "series" && targets.length > 0) {
    // The page the source was waiting for has arrived; stop showing the call
    // to action before the sync proves it (as a new cookie does for
    // NEEDS_CREDENTIAL).
    await prisma.source.updateMany({
      where: {
        id: { in: targets.map((target) => target.sourceId) },
        lastErrorCode: "NEEDS_CAPTURE",
      },
      data: { lastErrorCode: null, lastError: null },
    });
  }

  return {
    ok: true,
    plugin,
    url: key,
    kind,
    stored,
    matched: targets.length > 0 ? kind : null,
    seriesTitle: firstSharedTarget(targets)?.seriesTitle ?? null,
    queued,
  };
}

/* -------------------------------------------------------------------------- */
/* Runs                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The capture keys a sync of this series needs: the series page and every
 * chapter not yet completed.
 */
export async function relevantCaptureKeys(
  source: { seriesId: string; normalizedUrl: string | null },
  config: CaptureConfig,
): Promise<string[]> {
  const keys = new Set<string>();
  if (source.normalizedUrl) {
    const key = captureKeyFor(source.normalizedUrl, config);
    if (key) keys.add(key);
  }
  const chapters = await prisma.chapter.findMany({
    where: { seriesId: source.seriesId, status: { not: "COMPLETED" }, sourceUrl: { not: null } },
    select: { sourceUrl: true },
  });
  for (const chapter of chapters) {
    const key = chapter.sourceUrl ? captureKeyFor(chapter.sourceUrl, config) : null;
    if (key) keys.add(key);
  }
  return [...keys];
}

/** What a run was given: capture key → `updatedAt` of the row written, plus every matching row inspected. */
export interface CaptureSnapshot {
  dir: string;
  entries: Map<string, Date>;
  /**
   * Every matching DB row seen when building the snapshot (including rows that
   * could not be decrypted or did not fit the index cap). `needsFollowUpSync`
   * compares against this so an unreadable row never triggers an infinite loop.
   */
  seen?: Map<string, Date>;
}

/**
 * Write the stored captures among `keys` into `dir` (created) as `index.json`
 * plus one `.html` per page — the layout the SDK's `CaptureStore` reads. File
 * names are bare (`p0001.html`); the index stays under the SDK's 1 MB cap.
 */
export async function writeCaptureDir(
  dir: string,
  pluginId: string,
  keys: readonly string[],
): Promise<CaptureSnapshot> {
  // Private to Kiri's own user: the pages are decrypted copies.
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const entries = new Map<string, Date>();
  const seen = new Map<string, Date>();
  const index: { url: string; file: string; capturedAt: string; kind: string }[] = [];
  let indexBytes = 2;

  const rows: { id: string; url: string; updatedAt: Date }[] = [];
  for (const chunk of chunks([...new Set(keys)], KEY_CHUNK)) {
    const found = await prisma.capturedPage.findMany({
      where: { pluginId, url: { in: chunk } },
      select: { id: true, url: true, updatedAt: true },
      orderBy: { url: "asc" },
    });
    for (const row of found) {
      rows.push(row);
      seen.set(row.url, row.updatedAt);
    }
  }

  let indexFull = false;
  for (const batch of chunks(rows, WRITE_BATCH)) {
    if (indexFull) break;
    const full = await prisma.capturedPage.findMany({
      where: { id: { in: batch.map((row) => row.id) } },
      select: { url: true, kind: true, htmlEnc: true, capturedAt: true, updatedAt: true },
      orderBy: { url: "asc" },
    });
    for (const row of full) {
      seen.set(row.url, row.updatedAt);
      const html = openHtml(row.htmlEnc);
      if (html === null) continue; // APP_SECRET rotated past it, or corrupt: as if never captured.
      const file = `p${String(index.length + 1).padStart(4, "0")}.html`;
      const entry = {
        url: row.url,
        file,
        capturedAt: row.capturedAt.toISOString(),
        kind: row.kind,
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
      if (indexBytes + entryBytes > CAPTURE_LIMITS.maxIndexBytes) {
        indexFull = true;
        break;
      }
      await writeFile(path.join(dir, file), html, { encoding: "utf8", mode: 0o600 });
      index.push(entry);
      indexBytes += entryBytes;
      entries.set(row.url, row.updatedAt);
    }
  }
  await writeFile(path.join(dir, "index.json"), JSON.stringify(index), {
    encoding: "utf8",
    mode: 0o600,
  });
  return { dir, entries, seen };
}

/**
 * True when a capture among `keys` is newer than what the run was given (or
 * was not given at all) — the run could not have used it, so one more sync is
 * worth queueing. `keys` should be recomputed after the run: its first sync
 * learns the chapter list, and with it which chapter captures matter.
 */
export async function needsFollowUpSync(
  pluginId: string,
  keys: readonly string[],
  snapshot: Pick<CaptureSnapshot, "entries" | "seen">,
): Promise<boolean> {
  const baseline = snapshot.seen ?? snapshot.entries;
  for (const chunk of chunks([...new Set(keys)], KEY_CHUNK)) {
    const rows = await prisma.capturedPage.findMany({
      where: { pluginId, url: { in: chunk } },
      select: { url: true, updatedAt: true },
    });
    for (const row of rows) {
      const given = baseline.get(row.url);
      if (!given || row.updatedAt.getTime() > given.getTime()) return true;
    }
  }
  return false;
}

/**
 * Queue the one follow-up sync a run asks for at its end. Built by hand rather
 * than through `enqueueJob`, whose one-active-job rule would refuse it: the
 * run asking is itself still RUNNING (`enqueueJob` does nothing else — no
 * lease, no trigger — that this skips). Under a per-source advisory lock, so
 * two runs ending together cannot both add one; an already QUEUED sync (which
 * reads every capture when it starts) supersedes it. Nothing is queued for a
 * source that is gone or whose plugin is no longer ENABLED.
 */
export async function queueFollowUpSync(target: {
  seriesId: string;
  sourceId: string;
  pluginId: string;
}): Promise<boolean> {
  // A follow-up job (queued now or already waiting) supersedes any earlier
  // debounce timer for this source.
  cancelCaptureSyncFor(target.sourceId);
  const created = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`kiri:capture-follow-up:${target.sourceId}`}))`;
    const source = await tx.source.findUnique({
      where: { id: target.sourceId },
      select: { pluginId: true, normalizedUrl: true, plugin: { select: { status: true } } },
    });
    if (
      !source?.normalizedUrl ||
      source.pluginId !== target.pluginId ||
      source.plugin?.status !== "ENABLED"
    ) {
      return false;
    }
    const queued = await tx.job.findFirst({
      where: { sourceId: target.sourceId, kind: "SOURCE_SYNC", status: "QUEUED" },
      select: { id: true },
    });
    if (queued) return false;
    await tx.job.create({
      data: {
        kind: "SOURCE_SYNC",
        status: "QUEUED",
        seriesId: target.seriesId,
        sourceId: target.sourceId,
        pluginId: target.pluginId,
        configJson: {
          seriesId: target.seriesId,
          sourceId: target.sourceId,
          kind: "sync",
          autoSync: true,
        },
      },
    });
    return true;
  });
  if (created) triggerJobProcessing();
  return created;
}

/* -------------------------------------------------------------------------- */
/* Source view                                                                */
/* -------------------------------------------------------------------------- */

/** "Last captured" and "N chapters waiting for capture" for the series page. */
export async function sourceCaptureView(
  source: { id?: string; seriesId: string; normalizedUrl: string | null },
  plugin: CapturePlugin,
): Promise<SourceCaptureView> {
  const seriesKey = source.normalizedUrl
    ? captureKeyFor(source.normalizedUrl, plugin.config)
    : null;
  const chapters = await prisma.chapter.findMany({
    where: {
      seriesId: source.seriesId,
      status: { in: ["PENDING", "FAILED"] },
      sourceUrl: { not: null },
    },
    orderBy: { sortIndex: "asc" },
    select: { id: true, title: true, number: true, sourceUrl: true },
  });
  const keyed = chapters
    .map((chapter) => ({
      chapter,
      key: chapter.sourceUrl ? captureKeyFor(chapter.sourceUrl, plugin.config) : null,
    }))
    .filter((item): item is { chapter: (typeof chapters)[number]; key: string } => !!item.key);

  const wanted = [...new Set([...(seriesKey ? [seriesKey] : []), ...keyed.map((i) => i.key)])];
  const captured = new Map<string, Date>();
  for (const chunk of chunks(wanted, KEY_CHUNK)) {
    const rows = await prisma.capturedPage.findMany({
      where: { pluginId: plugin.id, url: { in: chunk } },
      select: { url: true, capturedAt: true },
    });
    for (const row of rows) captured.set(row.url, row.capturedAt);
  }

  const awaiting = keyed.filter((item) => !captured.has(item.key));
  return {
    seriesUrl: seriesKey,
    seriesCapturedAt: seriesKey ? (captured.get(seriesKey)?.toISOString() ?? null) : null,
    awaitingCount: awaiting.length,
    awaiting: awaiting.slice(0, SOURCE_CAPTURE_AWAITING_LIMIT).map(({ chapter }) => ({
      chapterId: chapter.id,
      title: chapter.title,
      number: chapter.number,
      url: chapter.sourceUrl as string,
    })),
    capturedPendingCount: keyed.length - awaiting.length,
    syncScheduled: source.id ? hasPendingCaptureSync(source.id) : false,
  };
}

export type PendingCapturesLookupResult =
  | { ok: false; reason: "unknown-host" | "not-a-capture-page" }
  | { ok: true; response: ExtensionPendingCapturesResponse };

/**
 * Given the URL of a series or chapter page the user currently has open,
 * return the uncaptured pending chapters of that series (if tracked).
 */
export async function pendingCapturesForUrl(url: string): Promise<PendingCapturesLookupResult> {
  const hostname = captureHostnameOf(url);
  if (hostname === null) return { ok: false, reason: "unknown-host" };
  const plugin = await capturePluginForHost(hostname);
  if (!plugin) return { ok: false, reason: "unknown-host" };

  const key = normalizeCaptureUrl(url, plugin.config.normalize);
  const kind =
    key === null
      ? null
      : (matchCapturePage(url, plugin.config.pages) ?? matchCapturePage(key, plugin.config.pages));
  if (key === null || kind === null) return { ok: false, reason: "not-a-capture-page" };

  // Instance-wide token: never describe a PRIVATE series (see CaptureMatchTarget).
  const target = firstSharedTarget(await matchCapture(plugin, key, kind));
  if (!target) {
    return {
      ok: true,
      response: {
        matched: false,
        seriesId: null,
        seriesTitle: null,
        seriesUrl: null,
        awaitingCount: 0,
        capturedPendingCount: 0,
        chapters: [],
      },
    };
  }

  const source = await prisma.source.findUnique({
    where: { id: target.sourceId },
    select: { id: true, seriesId: true, normalizedUrl: true },
  });
  if (!source) {
    return {
      ok: true,
      response: {
        matched: false,
        seriesId: null,
        seriesTitle: null,
        seriesUrl: null,
        awaitingCount: 0,
        capturedPendingCount: 0,
        chapters: [],
      },
    };
  }

  const view = await sourceCaptureView(source, plugin);
  return {
    ok: true,
    response: {
      matched: true,
      seriesId: target.seriesId,
      seriesTitle: target.seriesTitle,
      seriesUrl: view.seriesUrl,
      awaitingCount: view.awaitingCount,
      capturedPendingCount: view.capturedPendingCount,
      chapters: view.awaiting,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Retention                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Delete chapter captures whose chapters are all COMPLETED across every series
 * using this plugin (optionally restricted to keys belonging to one series'
 * completed chapters). Returns how many went.
 */
export async function deleteCompletedChapterCaptures(
  plugin: CapturePlugin,
  seriesId?: string,
): Promise<number> {
  const chapters = await prisma.chapter.findMany({
    where: {
      sourceUrl: { not: null },
      series: { source: { is: { pluginId: plugin.id } } },
    },
    select: { seriesId: true, sourceUrl: true, status: true },
  });
  // key → every chapter using it is complete (one capture can serve two series).
  const complete = new Map<string, boolean>();
  const scoped = seriesId ? new Set<string>() : null;
  for (const chapter of chapters) {
    const key = chapter.sourceUrl ? captureKeyFor(chapter.sourceUrl, plugin.config) : null;
    if (!key) continue;
    if (scoped && chapter.seriesId === seriesId && chapter.status === "COMPLETED") {
      scoped.add(key);
    }
    complete.set(key, (complete.get(key) ?? true) && chapter.status === "COMPLETED");
  }
  const done = [...complete.entries()]
    .filter(([key, value]) => value && (!scoped || scoped.has(key)))
    .map(([key]) => key);
  let deleted = 0;
  for (const chunk of chunks(done, KEY_CHUNK)) {
    const result = await prisma.capturedPage.deleteMany({
      where: { pluginId: plugin.id, kind: "chapter", url: { in: chunk } },
    });
    deleted += result.count;
  }
  return deleted;
}

export interface CapturePurgeResult {
  chapterCapturesDeleted: number;
  seriesCapturesDeleted: number;
}

/** The `runRetention()` step for captured pages. */
export async function purgeCaptures(now: Date = new Date()): Promise<CapturePurgeResult> {
  const result: CapturePurgeResult = { chapterCapturesDeleted: 0, seriesCapturesDeleted: 0 };

  const oldChapters = await prisma.capturedPage.deleteMany({
    where: {
      kind: "chapter",
      updatedAt: { lt: new Date(now.getTime() - CHAPTER_CAPTURE_MAX_AGE_DAYS * DAY_MS) },
    },
  });
  result.chapterCapturesDeleted += oldChapters.count;
  const oldSeries = await prisma.capturedPage.deleteMany({
    where: {
      kind: "series",
      updatedAt: { lt: new Date(now.getTime() - SERIES_CAPTURE_MAX_AGE_DAYS * DAY_MS) },
    },
  });
  result.seriesCapturesDeleted += oldSeries.count;

  const owners = await prisma.capturedPage.findMany({
    distinct: ["pluginId"],
    select: { pluginId: true },
  });
  const graceCutoff = new Date(now.getTime() - UNUSED_SERIES_CAPTURE_GRACE_DAYS * DAY_MS);
  for (const { pluginId } of owners) {
    const row = await prisma.plugin.findUnique({
      where: { id: pluginId },
      select: { id: true, name: true, captureConfig: true },
    });
    const plugin = row ? capturePluginOf(row) : null;
    if (!plugin) {
      // The plugin dropped its capture block: nothing will ever read these.
      const chapters = await prisma.capturedPage.deleteMany({
        where: { pluginId, kind: "chapter" },
      });
      const series = await prisma.capturedPage.deleteMany({ where: { pluginId } });
      result.chapterCapturesDeleted += chapters.count;
      result.seriesCapturesDeleted += series.count;
      continue;
    }

    result.chapterCapturesDeleted += await deleteCompletedChapterCaptures(plugin);

    const sources = await prisma.source.findMany({
      where: { pluginId, normalizedUrl: { not: null } },
      select: { normalizedUrl: true },
    });
    const used = new Set(
      sources
        .map((source) =>
          source.normalizedUrl ? captureKeyFor(source.normalizedUrl, plugin.config) : null,
        )
        .filter((key): key is string => key !== null),
    );
    const stale = await prisma.capturedPage.findMany({
      where: { pluginId, kind: "series", updatedAt: { lt: graceCutoff } },
      select: { id: true, url: true },
    });
    const unused = stale.filter((capture) => !used.has(capture.url)).map((capture) => capture.id);
    for (const chunk of chunks(unused, KEY_CHUNK)) {
      const deleted = await prisma.capturedPage.deleteMany({ where: { id: { in: chunk } } });
      result.seriesCapturesDeleted += deleted.count;
    }
  }
  return result;
}
