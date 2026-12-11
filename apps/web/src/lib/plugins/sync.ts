/**
 * Running one sync (or verify) of a series against its plugin.
 *
 * The plugin owns the series directory and the manifest; the host owns the
 * database. So a sync is: pick the credential, run the subprocess, forward its
 * events to the job, then **ingest the manifest** and turn what changed into
 * notifications. Nothing here parses HTML or touches an image.
 *
 * Rules that come straight from V1 and are worth keeping:
 *   - a failed sync leaves the previous chapters alone; the source carries the
 *     error, the library does not lose anything;
 *   - `NEEDS_CREDENTIAL` is not a retry — retrying without a new cookie just
 *     burns the site's patience — it is a notification asking for one;
 *   - an **automatic** sync that found nothing new says nothing at all. Only
 *     new chapters, and manual runs, are worth a notification.
 *
 * Capture mode (docs/CAPTURE-MODE.md): for a plugin with a `capture` block
 * the run also gets `KIRI_CAPTURE_DIR` — the stored captures of the series
 * page and of every chapter not yet completed, written to a read-only
 * per-job directory that is deleted afterwards. A missing series page
 * (`NEEDS_CAPTURE`) parks the source as PENDING with that code — a call to
 * action, not a failure — and when the run ends it queues one follow-up sync
 * if pages it could not have seen have arrived meanwhile.
 */
import { z } from "zod";
import { ManifestError } from "@/lib/content/manifest";
import { ingestManifest, type IngestResult } from "@/lib/content/ingest";
import { ensureDir, libraryDir, removeDirSafe, resolveInside } from "@/lib/content/store";
import { credentialForSource } from "@/lib/plugins/credentials";
import { filterPluginSettings } from "@/lib/plugins/descriptor";
import { getEnv } from "@/lib/env";
import { JobFailure, type JobContext } from "@/lib/jobs/types";
import { createNotifications } from "@/lib/notifications";
import { loadPlugin } from "@/lib/plugins/registry";
import { spawnPlugin, type PluginEvent, type PluginFailure } from "@/lib/plugins/process";
import { bundledSdkVersion, resolveSdkDir } from "@/lib/plugins/sdk-link";
import { readSourceConfig } from "@/lib/plugins/serialize";
import { prisma } from "@/lib/prisma";
import { readGlobalPluginSettings } from "@/lib/plugins/app-settings";
import {
  deleteCompletedChapterCaptures,
  needsFollowUpSync,
  queueFollowUpSync,
  relevantCaptureKeys,
  writeCaptureDir,
  type CapturePlugin,
  type CaptureSnapshot,
} from "@/lib/plugins/captures";

/** Page downloads a plugin may run in parallel. */
export const SYNC_CONCURRENCY = 4;
/** Silence from the plugin that means it is wedged. */
export const SYNC_IDLE_TIMEOUT_MS = 300_000;

export const syncConfigSchema = z.object({
  seriesId: z.uuid(),
  sourceId: z.uuid(),
  kind: z.enum(["sync", "verify"]).default("sync"),
  /** Set by the scheduler; suppresses "nothing changed" notifications. */
  autoSync: z.boolean().optional(),
});
export type SyncJobConfig = z.infer<typeof syncConfigSchema>;

export interface SyncResult {
  kind: "sync" | "verify";
  chaptersCreated: number;
  chaptersUpdated: number;
  chaptersMissing: number;
  pagesUpserted: number;
  newChapters: number;
  /** `data` from the plugin's `result` event. */
  pluginResult: unknown;
  warnings: string[];
  credentialOrigin: "series" | "plugin" | "none";
  sandboxed: boolean;
  /**
   * Capture mode: chapters this run skipped because their page has not been
   * captured yet (the plugin's `chaptersAwaitingCapture`); null for other
   * plugins and for `verify`.
   */
  chaptersAwaitingCapture: number | null;
  /** Capture mode: pages handed to the plugin (`KIRI_CAPTURE_DIR`); null otherwise. */
  capturesProvided: number | null;
  /** Capture mode: a follow-up sync was queued for pages that arrived during the run. */
  followUpQueued: boolean;
}

/** `chaptersAwaitingCapture` from a plugin's `result` data, if it reported one. */
export function readChaptersAwaitingCapture(data: unknown): number | null {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const value = (data as Record<string, unknown>)["chaptersAwaitingCapture"];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Failure handling                                                           */
/* -------------------------------------------------------------------------- */

/** Codes the scheduler may retry by itself. */
const RETRYABLE = new Set(["RATE_LIMITED", "NETWORK", "IO"]);

async function failSource(sourceId: string, code: string, message: string): Promise<void> {
  await prisma.source
    .update({
      where: { id: sourceId },
      data: { status: "FAILED", lastError: message.slice(0, 2000), lastErrorCode: code },
    })
    .catch(() => undefined);
}

/* -------------------------------------------------------------------------- */
/* The job                                                                    */
/* -------------------------------------------------------------------------- */

export async function runSourceSync(ctx: JobContext): Promise<SyncResult> {
  const parsed = syncConfigSchema.safeParse(ctx.job.config);
  if (!parsed.success) {
    throw new JobFailure("INVALID_CONFIG", `Invalid source-sync config: ${parsed.error.message}`);
  }
  const config = parsed.data;
  const verify = config.kind === "verify";

  /* 1. Source and plugin -------------------------------------------------- */
  const source = await prisma.source.findUnique({
    where: { id: config.sourceId },
    include: { plugin: true },
  });
  if (!source || source.seriesId !== config.seriesId) {
    throw new JobFailure("SOURCE_MISSING", "This series no longer has that content source.");
  }
  if (!source.normalizedUrl && !verify) {
    throw new JobFailure("SOURCE_MISSING", "This series has no link to sync from.");
  }

  if (!source.plugin) {
    await prisma.source.update({
      where: { id: source.id },
      data: { status: "NEEDS_PLUGIN", lastErrorCode: "PLUGIN_UNAVAILABLE" },
    });
    throw new JobFailure(
      "PLUGIN_UNAVAILABLE",
      "The plugin for this series is not installed. Install it from Admin -> Plugins.",
    );
  }
  if (source.plugin.status !== "ENABLED") {
    throw new JobFailure(
      "PLUGIN_UNAVAILABLE",
      `${source.plugin.name} is ${source.plugin.status.toLowerCase()}; enable it to sync.`,
    );
  }
  const plugin = await loadPlugin(source.plugin);
  if (!plugin) {
    throw new JobFailure(
      "PLUGIN_UNAVAILABLE",
      `${source.plugin.name} is installed but its files are unreadable.`,
    );
  }

  /* 2. Credential and settings ------------------------------------------- */
  const credential = await credentialForSource(source);
  if (credential.origin !== "none") {
    ctx.log(`Using the ${credential.origin === "series" ? "series" : "plugin"} cookie`);
  }
  const settings = filterPluginSettings(
    plugin.descriptor,
    readSourceConfig(source.configJson).settings,
  );
  const appSettings = await readGlobalPluginSettings();

  const outputDir = libraryDir(config.seriesId);
  await ensureDir(outputDir);
  const scratch = resolveInside(ctx.tmpDir, "plugin");
  await ensureDir(scratch);

  await prisma.source.update({
    where: { id: source.id },
    data: { status: "RUNNING", lastError: null, lastErrorCode: null },
  });

  // Capture mode. The config comes from the descriptor on disk, not the row:
  // it is what the SDK will enforce. The directory is a sibling of the
  // writable scratch directory, so the sandbox can grant it read-only.
  const capturePlugin: CapturePlugin | null =
    verify || !plugin.descriptor.capture
      ? null
      : { id: plugin.row.id, name: plugin.row.name, config: plugin.descriptor.capture };
  const captureDir = capturePlugin ? resolveInside(ctx.tmpDir, "captures") : null;
  try {
    return await runWithCaptures(ctx, {
      config,
      verify,
      source,
      plugin,
      credential,
      settings,
      appSettings,
      outputDir,
      scratch,
      capturePlugin,
      captureDir,
    });
  } finally {
    if (captureDir) await removeDirSafe(captureDir).catch(() => undefined);
  }
}

interface RunInput {
  config: SyncJobConfig;
  verify: boolean;
  source: { id: string; seriesId: string; normalizedUrl: string | null };
  plugin: NonNullable<Awaited<ReturnType<typeof loadPlugin>>>;
  credential: Awaited<ReturnType<typeof credentialForSource>>;
  settings: Record<string, string | number | boolean>;
  appSettings: Awaited<ReturnType<typeof readGlobalPluginSettings>>;
  outputDir: string;
  scratch: string;
  capturePlugin: CapturePlugin | null;
  captureDir: string | null;
}

async function runWithCaptures(ctx: JobContext, input: RunInput): Promise<SyncResult> {
  const { config, verify, source, plugin, credential, settings, appSettings, outputDir, scratch } =
    input;
  const { capturePlugin, captureDir } = input;

  let snapshot: CaptureSnapshot | null = null;
  if (capturePlugin && captureDir) {
    const keys = await relevantCaptureKeys(source, capturePlugin.config);
    snapshot = await writeCaptureDir(captureDir, capturePlugin.id, keys);
    ctx.log(
      `Capture mode: ${snapshot.entries.size} captured page(s) of ${keys.length} wanted handed to the plugin`,
    );
  }

  /** After the run: one more sync if pages it could not have seen are stored now. */
  const followUp = async (): Promise<boolean> => {
    if (!capturePlugin || !snapshot) return false;
    try {
      const keys = await relevantCaptureKeys(source, capturePlugin.config);
      if (!(await needsFollowUpSync(capturePlugin.id, keys, snapshot))) return false;
      const queued = await queueFollowUpSync({
        seriesId: config.seriesId,
        sourceId: source.id,
        pluginId: capturePlugin.id,
      });
      if (queued) ctx.log("New captures arrived during this run; another sync is queued");
      return queued;
    } catch (error) {
      ctx.log(`Could not check for newer captures: ${String(error)}`);
      return false;
    }
  };

  /* 3. Run ---------------------------------------------------------------- */
  const args = verify
    ? ["--output", outputDir]
    : [source.normalizedUrl ?? "", "--output", outputDir];

  ctx.log(`${verify ? "Verifying" : "Syncing"} with ${plugin.row.name} ${plugin.row.version}`);

  const run = await spawnPlugin({
    plugin: {
      id: plugin.row.id,
      dir: plugin.dir,
      entryPath: plugin.entryPath,
      descriptor: plugin.descriptor,
    },
    verb: verify ? "verify" : "sync",
    args,
    outputDir,
    tmpDir: scratch,
    sdkDir: resolveSdkDir(),
    signal: ctx.signal,
    timeouts: { idle: SYNC_IDLE_TIMEOUT_MS, total: getEnv().JOB_TIMEOUT_MS },
    ...(captureDir ? { captureDir } : {}),
    env: {
      ...(captureDir ? { KIRI_CAPTURE_DIR: captureDir } : {}),
      ...(credential.cookie ? { KIRI_COOKIE: credential.cookie } : {}),
      ...(credential.userAgent ? { KIRI_USER_AGENT: credential.userAgent } : {}),
      KIRI_OUTPUT_DIR: outputDir,
      KIRI_PLUGIN_DIR: plugin.dir,
      // The SDK version we actually linked, not the descriptor's range:
      // the SDK re-checks its own range against this and exits 7 on a
      // mismatch.
      KIRI_SDK_VERSION: bundledSdkVersion(),
      KIRI_APP_VERSION: process.env["NEXT_PUBLIC_APP_VERSION"] ?? "dev",
      KIRI_CONCURRENCY: String(SYNC_CONCURRENCY),
      KIRI_SETTINGS: JSON.stringify(settings),
      ...(appSettings.verbosePluginLogging ? { KIRI_VERBOSE: "1" } : {}),
    },
    onEvent: (event) => void forwardEvent(ctx, event),
    onStderr: (line) => ctx.log(line),
    onUnparsed: (line) => ctx.log(`[stdout] ${line}`),
  });

  if (run.retriedWithoutSandbox) {
    ctx.log("The sandbox blocked this plugin; it was re-run without it (KIRI_PLUGIN_SANDBOX=warn)");
  }

  /* 4. Failures ----------------------------------------------------------- */
  if (run.error) {
    await handleFailure(ctx, source.id, config, run.error, followUp);
  }

  /* 5. Ingest ------------------------------------------------------------- */
  let ingest: IngestResult;
  try {
    ingest = await ingestManifest(config.seriesId, { reason: "sync" });
  } catch (error) {
    if (error instanceof ManifestError) {
      await failSource(source.id, "MANIFEST_MISSING", error.message);
      await followUp();
      throw new JobFailure(
        "MANIFEST_MISSING",
        `${plugin.row.name} finished without writing a manifest: ${error.message}`,
      );
    }
    throw error;
  }
  for (const warning of ingest.warnings) ctx.log(`[ingest] ${warning}`);

  await prisma.source.update({
    where: { id: source.id },
    data: {
      status: "READY",
      lastError: null,
      lastErrorCode: null,
      ...(verify ? {} : { lastSyncedAt: new Date() }),
    },
  });

  const chaptersAwaitingCapture = capturePlugin ? readChaptersAwaitingCapture(run.result) : null;
  let followUpQueued = false;
  if (capturePlugin) {
    // Completed chapters no longer need their page; free the space now rather
    // than at the next retention sweep.
    const freed = await deleteCompletedChapterCaptures(capturePlugin, config.seriesId).catch(
      () => 0,
    );
    if (freed > 0) ctx.log(`Dropped ${freed} capture(s) of completed chapters`);
    if (chaptersAwaitingCapture) {
      ctx.log(`${chaptersAwaitingCapture} chapter(s) are waiting for their page to be captured`);
    }
    followUpQueued = await followUp();
  }

  /* 6. Notifications ------------------------------------------------------ */
  // One notification per run, never one per chapter. The person who asked
  // for a manual run gets the "finished" summary instead of a NEW_CHAPTER
  // on top of it.
  const requester = !config.autoSync ? ctx.job.requestedById : null;
  const seriesTitle = await notifyNewChapters(config.seriesId, ingest, requester);
  if (requester) {
    const awaiting =
      chaptersAwaitingCapture && chaptersAwaitingCapture > 0
        ? ` ${chaptersAwaitingCapture} chapter(s) are waiting for you to open them in your browser.`
        : "";
    const newCount = ingest.newlyCompleted.length;
    await createNotifications({
      userIds: [requester],
      type: "SYNC_COMPLETED",
      title: `${seriesTitle ?? "Series"}: ${verify ? "verify" : "sync"} finished`,
      message:
        (newCount > 0
          ? `${newCount} new ${newCount === 1 ? "chapter is" : "chapters are"} ready to read` +
            withRange(ingest.newlyCompleted) +
            "."
          : "No new chapters this time.") + awaiting,
      link: `/series/${config.seriesId}`,
      seriesId: config.seriesId,
      jobId: ctx.job.id,
      dedupeKey: `sync-done:${ctx.job.id}`,
    });
  }

  return {
    kind: config.kind,
    chaptersCreated: ingest.chaptersCreated,
    chaptersUpdated: ingest.chaptersUpdated,
    chaptersMissing: ingest.chaptersMissing,
    pagesUpserted: ingest.pagesUpserted,
    newChapters: ingest.newlyCompleted.length,
    pluginResult: run.result ?? null,
    warnings: ingest.warnings,
    credentialOrigin: credential.origin,
    sandboxed: run.sandboxed,
    chaptersAwaitingCapture,
    capturesProvided: snapshot ? snapshot.entries.size : null,
    followUpQueued,
  };
}

/* -------------------------------------------------------------------------- */
/* Pieces                                                                     */
/* -------------------------------------------------------------------------- */

/** Plugin events into job progress and the job log. */
async function forwardEvent(ctx: JobContext, event: PluginEvent): Promise<void> {
  switch (event.t) {
    case "progress":
      await ctx.progress({
        phase: event.phase,
        current: event.current,
        total: event.total,
        ...(event.chapterSlug === undefined ? {} : { chapterSlug: event.chapterSlug }),
        // `page` events reuse current/total for the pages of one chapter; the
        // chapter counter rides along separately (the runner merges updates,
        // so it survives until the next chapter) and the UI can say "3 of 66".
        ...(event.phase === "chapter" || event.phase === "verify"
          ? { chapterCurrent: event.current, chapterTotal: event.total }
          : {}),
      });
      return;
    case "log":
      if (event.level === "debug") return;
      ctx.log(`[${event.level}] ${event.msg}`);
      return;
    case "chapter":
      if (event.status === "failed") ctx.log(`Chapter ${event.slug} failed`);
      return;
    case "hello":
      ctx.log(`${event.plugin} ${event.version} (sdk ${event.sdk})`);
      return;
    default:
      return;
  }
}

/**
 * Turn a plugin failure into a job failure, after recording it on the source
 * and telling somebody who can fix it.
 */
async function handleFailure(
  ctx: JobContext,
  sourceId: string,
  config: SyncJobConfig,
  failure: PluginFailure,
  followUp: () => Promise<boolean> = async () => false,
): Promise<never> {
  const message = failure.hint ? `${failure.message} — ${failure.hint}` : failure.message;

  // Capture mode: the series page has not been captured yet. That is the
  // normal first state of such a source, a call to action rather than a
  // failure: PENDING, no SYNC_FAILED notification, no retry.
  if (failure.code === "NEEDS_CAPTURE") {
    await prisma.source
      .update({
        where: { id: sourceId },
        data: {
          status: "PENDING",
          lastError: message.slice(0, 2000),
          lastErrorCode: "NEEDS_CAPTURE",
        },
      })
      .catch(() => undefined);
    // Queue the follow-up only after the source state is written, so a newly
    // claimed follow-up job can never be overwritten with PENDING/NEEDS_CAPTURE.
    await followUp();
    throw new JobFailure("NEEDS_CAPTURE", message, { retryable: false });
  }

  // User cancellation is not a broken source: restore PENDING (or READY if
  // synced before) and do not emit a SYNC_FAILED notification.
  if (failure.code === "CANCELLED") {
    await prisma.source.updateMany({
      where: { id: sourceId, status: "RUNNING" },
      data: { status: "PENDING" },
    });
    throw new JobFailure("CANCELLED", message, { retryable: false });
  }
  await failSource(sourceId, failure.code, message);
  // Capture mode: whatever went wrong, pages that arrived during the run get
  // their sync (after the source state is written, as above). A cancelled run
  // gets none: the user asked it to stop.
  await followUp();

  if (failure.code === "NEEDS_CREDENTIAL") {
    const series = await prisma.series.findUnique({
      where: { id: config.seriesId },
      select: { title: true, createdById: true },
    });
    if (series) {
      await createNotifications({
        userIds: [series.createdById],
        type: "NEEDS_CREDENTIAL",
        title: `${series.title} needs a cookie`,
        message:
          `${message} Paste a fresh cookie and matching User-Agent on the series page, ` +
          "or capture one with the Kiri Browser Bridge extension.",
        link: `/series/${config.seriesId}`,
        seriesId: config.seriesId,
        jobId: ctx.job.id,
        dedupeKey: `needs-credential:${config.seriesId}`,
      });
    }
    throw new JobFailure("NEEDS_CREDENTIAL", message, { retryable: false });
  }

  if (!config.autoSync && ctx.job.requestedById) {
    await createNotifications({
      userIds: [ctx.job.requestedById],
      type: "SYNC_FAILED",
      title: config.kind === "verify" ? "Verify failed" : "Sync failed",
      message,
      link: `/series/${config.seriesId}`,
      seriesId: config.seriesId,
      jobId: ctx.job.id,
      dedupeKey: `sync-failed:${ctx.job.id}`,
    });
  }

  throw new JobFailure(failure.code, message, {
    retryable: failure.retryable || RETRYABLE.has(failure.code),
  });
}

/** "chapters 1–66" / "chapter 5" when the new chapters are numbered, else null. */
export function describeChapterRange(chapters: IngestResult["newlyCompleted"]): string | null {
  const numbers = chapters.map((chapter) => chapter.number).filter((n): n is number => n !== null);
  if (numbers.length === 0) return null;
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  return min === max ? `chapter ${min}` : `chapters ${min}–${max}`;
}

function withRange(chapters: IngestResult["newlyCompleted"]): string {
  const range = describeChapterRange(chapters);
  return range ? ` (${range})` : "";
}

/**
 * One NEW_CHAPTER per run for everyone with this series in their library
 * (minus `excludeUserId`, who gets the sync summary instead). A first sync
 * that pulls 66 chapters is one notification, not 66. Returns the series
 * title so the caller need not look it up again.
 */
async function notifyNewChapters(
  seriesId: string,
  ingest: IngestResult,
  excludeUserId: string | null,
): Promise<string | null> {
  const series = await prisma.series.findUnique({
    where: { id: seriesId },
    select: { title: true },
  });
  const chapters = ingest.newlyCompleted;
  const first = chapters[0];
  if (!series || !first) return series?.title ?? null;

  const trackers = await prisma.libraryEntry.findMany({
    where: { seriesId, ...(excludeUserId ? { userId: { not: excludeUserId } } : {}) },
    select: { userId: true },
  });
  if (trackers.length === 0) return series.title;

  const single = chapters.length === 1;
  const label = first.number === null ? first.title : `Chapter ${first.number}`;
  await createNotifications({
    userIds: trackers.map((entry) => entry.userId),
    type: "NEW_CHAPTER",
    title: single
      ? `${series.title}: ${label}`
      : `${series.title}: ${chapters.length} new chapters`,
    message: single ? first.title : `Ready to read${withRange(chapters)}.`,
    link: single ? `/read?series=${seriesId}&chapter=${first.chapterId}` : `/series/${seriesId}`,
    seriesId,
    // A chapter completes once, so its id also names the run that completed it.
    dedupeKey: `new-chapter:${first.chapterId}`,
  });
  return series.title;
}
