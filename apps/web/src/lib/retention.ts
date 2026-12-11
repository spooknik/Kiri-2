/**
 * Housekeeping that keeps the database from growing without bound.
 *
 * V1 never expired notifications; here they age out after
 * `AppSetting.notificationRetentionDays`, invites that nobody redeemed are
 * flipped to EXPIRED so the admin list tells the truth, and better-auth's
 * `session` / `verification` rows are dropped once past their own expiry
 * (better-auth only ignores them, it never deletes them).
 *
 * Captured pages (capture mode) are pruned here too — see `purgeCaptures`.
 *
 * Scheduled from src/instrumentation.ts today; Phase 2's job runner will take
 * this over as a periodic job. It never throws — a failed sweep must not take
 * the server down — and reports whatever it managed to delete.
 */
import { InviteStatus } from "@/generated/prisma/client";
import { purgeOldJobTmpDirs } from "@/lib/jobs/tmp";
import { purgeOldNotifications } from "@/lib/notifications";
import { purgeCaptures } from "@/lib/plugins/captures";
import { prisma } from "@/lib/prisma";
import { getAppSettings } from "@/lib/settings";
import { purgeExpiredUploads } from "@/lib/uploads/sessions";

export interface RetentionResult {
  notificationsPurged: number;
  invitesExpired: number;
  sessionsDeleted: number;
  verificationsDeleted: number;
  /** Terminal jobs whose `outputLog` was cleared past `jobLogRetentionDays`. */
  jobLogsCleared: number;
  /** Chunked-upload sessions past their 24 h expiry. */
  uploadsPurged: number;
  /** `DATA_ROOT/tmp/jobs/*` directories a crashed worker left behind. */
  jobTmpDirsRemoved: number;
  /** Chapter captures of completed chapters, or older than 30 days. */
  chapterCapturesDeleted: number;
  /** Series captures older than 90 days, or unused for a week. */
  seriesCapturesDeleted: number;
  durationMs: number;
  /** Set when any step threw; earlier and later steps still run and report counts. */
  error: string | null;
}

export async function runRetention(): Promise<RetentionResult> {
  const startedAt = Date.now();
  const result: RetentionResult = {
    notificationsPurged: 0,
    invitesExpired: 0,
    sessionsDeleted: 0,
    verificationsDeleted: 0,
    jobLogsCleared: 0,
    uploadsPurged: 0,
    jobTmpDirsRemoved: 0,
    chapterCapturesDeleted: 0,
    seriesCapturesDeleted: 0,
    durationMs: 0,
    error: null,
  };

  const errors: string[] = [];
  const runStep = async (label: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(`${label}: ${msg}`);
      console.error(`[retention] ${label} failed`, error);
    }
  };

  const now = new Date();
  let settings: Awaited<ReturnType<typeof getAppSettings>> | null = null;
  await runStep("settings", async () => {
    settings = await getAppSettings();
  });

  if (settings) {
    const s = settings as Awaited<ReturnType<typeof getAppSettings>>;
    await runStep("notifications", async () => {
      result.notificationsPurged = await purgeOldNotifications(s.notificationRetentionDays);
    });
    await runStep("job-logs", async () => {
      const cutoff = new Date(now.getTime() - s.jobLogRetentionDays * 24 * 60 * 60 * 1000);
      const cleared = await prisma.job.updateMany({
        where: {
          status: { in: ["SUCCEEDED", "FAILED", "CANCELLED"] },
          finishedAt: { lt: cutoff },
          outputLog: { not: null },
        },
        data: { outputLog: null },
      });
      result.jobLogsCleared = cleared.count;
    });
  }

  await runStep("invites", async () => {
    const expired = await prisma.invite.updateMany({
      where: { status: InviteStatus.PENDING, expiresAt: { lte: now } },
      data: { status: InviteStatus.EXPIRED },
    });
    result.invitesExpired = expired.count;
  });

  await runStep("sessions", async () => {
    const sessions = await prisma.session.deleteMany({ where: { expiresAt: { lt: now } } });
    result.sessionsDeleted = sessions.count;
  });

  await runStep("verifications", async () => {
    const verifications = await prisma.verification.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    result.verificationsDeleted = verifications.count;
  });

  await runStep("captures", async () => {
    const purged = await purgeCaptures(now);
    result.chapterCapturesDeleted = purged.chapterCapturesDeleted;
    result.seriesCapturesDeleted = purged.seriesCapturesDeleted;
  });

  // Disk, not rows: run independently so a database blip never skips disk cleanup.
  await runStep("uploads", async () => {
    result.uploadsPurged = await purgeExpiredUploads();
  });
  await runStep("job-tmp", async () => {
    result.jobTmpDirsRemoved = await purgeOldJobTmpDirs();
  });

  if (errors.length > 0) {
    result.error = errors.join("; ");
  }

  result.durationMs = Date.now() - startedAt;
  return result;
}
