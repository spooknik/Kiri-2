import type { JobProgress, JobStatus } from "@/lib/contracts/content";

export interface JobProgressSummary {
  /** 0–100, or null when there is nothing to measure yet (bar shows as indeterminate). */
  percent: number | null;
  /** Human line such as "Chapter 3 of 66 · page 12/30", or null. */
  detail: string | null;
}

function ratio(current: number | undefined, total: number | undefined): number | null {
  if (total === undefined || total <= 0) return null;
  return Math.min(1, Math.max(0, (current ?? 0) / total));
}

function toPercent(value: number | null): number | null {
  return value === null ? null : Math.round(value * 100);
}

function counted(label: string, current: number | undefined, total: number | undefined): string {
  return total !== undefined && total > 1 ? `${label} (${current ?? 0}/${total})` : label;
}

/**
 * Reads a job's progress the way a person would: which chapter of how many,
 * and how far into that chapter's pages. Source syncs report `chapter` then
 * many `page` events per chapter; the chapter counter rides along in
 * `chapterCurrent`/`chapterTotal`, so the bar can move smoothly across the
 * whole run instead of refilling for every chapter.
 */
export function summarizeJobProgress(
  progress: JobProgress,
  status: JobStatus = "RUNNING",
): JobProgressSummary {
  if (status === "QUEUED") return { percent: null, detail: "Waiting to start…" };

  const { phase, current, total, chapterCurrent, chapterTotal } = progress;

  if ((phase === "chapter" || phase === "page") && chapterTotal && chapterTotal > 0) {
    const chapter = Math.min(Math.max(chapterCurrent ?? 1, 1), chapterTotal);
    const pageShare = phase === "page" ? (ratio(current, total) ?? 0) : 0;
    const pages =
      phase === "page" && total !== undefined && total > 0
        ? ` · page ${current ?? 0}/${total}`
        : "";
    return {
      percent: toPercent((chapter - 1 + pageShare) / chapterTotal),
      detail: `Chapter ${chapter} of ${chapterTotal}${pages}`,
    };
  }

  switch (phase) {
    case undefined:
      return { percent: null, detail: "Starting…" };
    case "resolve":
      return { percent: null, detail: "Looking up the series…" };
    case "cover":
      return { percent: null, detail: "Fetching the cover…" };
    case "discover":
      return {
        percent: total && total > 1 ? toPercent(ratio(current, total)) : null,
        detail: counted("Finding chapters…", current, total),
      };
    case "verify":
      return {
        percent: toPercent(ratio(current, total)),
        detail:
          total !== undefined && total > 0
            ? `Checking chapter ${current ?? 0} of ${total}`
            : "Checking files…",
      };
    case "page":
      // A plugin that never announced chapters: pages are all we know.
      return {
        percent: toPercent(ratio(current, total)),
        detail: total ? `Page ${current ?? 0} of ${total}` : null,
      };
    default: {
      const label = phase.charAt(0).toUpperCase() + phase.slice(1);
      return {
        percent: toPercent(ratio(current, total)),
        detail: total !== undefined && total > 0 ? `${label} ${current ?? 0}/${total}` : label,
      };
    }
  }
}
