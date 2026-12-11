"use client";

import { useState } from "react";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui";
import { useCancelJob } from "@/hooks/use-jobs";
import { cn } from "@/lib/cn";
import type { JobView } from "@/lib/contracts/content";
import { JOB_KIND_LABELS } from "./job-labels";
import { JobProgressBar } from "./job-progress-bar";
import { summarizeJobProgress } from "./job-progress";

export interface JobStatusStripProps {
  /** Usually a series' jobs from `useSeriesJobs`, already flattened. */
  jobs: JobView[];
  className?: string;
}

/**
 * Pick which jobs to render in the status strip:
 * - Every active (`QUEUED` / `RUNNING`) job, unless dismissed.
 * - At most one `FAILED` job per `kind`, and only if it is the newest
 *   non-cancelled job of that kind (so older failures clear once a newer run
 *   queues, runs, or succeeds, and repeated failures don't stack).
 * - Never `NEEDS_CAPTURE`: capture mode surfaces that as a call to action in
 *   `SourceSection`, not as a red failure banner.
 */
export function visibleStatusJobs(
  jobs: readonly JobView[],
  dismissed: ReadonlySet<string> = new Set(),
): JobView[] {
  const latestByKind = new Map<JobView["kind"], { job: JobView; at: number }>();
  for (const job of jobs) {
    if (job.status === "CANCELLED") continue;
    const at = Date.parse(job.createdAt);
    const ts = Number.isFinite(at) ? at : 0;
    const current = latestByKind.get(job.kind);
    if (!current || ts > current.at) {
      latestByKind.set(job.kind, { job, at: ts });
    }
  }

  const latestFailedIds = new Set<string>();
  for (const { job } of latestByKind.values()) {
    if (job.status === "FAILED" && job.errorCode !== "NEEDS_CAPTURE") {
      latestFailedIds.add(job.id);
    }
  }

  return jobs.filter((job) => {
    if (dismissed.has(job.id)) return false;
    if (job.status === "QUEUED" || job.status === "RUNNING") return true;
    return latestFailedIds.has(job.id);
  });
}

/**
 * Shows a series' queued/running jobs with progress + cancel, and the latest
 * unsuperseded failed job per kind — dismissible locally (there's no
 * server-side "dismiss", it's purely a client-side hide).
 */
export function JobStatusStrip({ jobs, className }: JobStatusStripProps) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const cancelJob = useCancelJob();

  const visible = visibleStatusJobs(jobs, dismissed);

  if (visible.length === 0) return null;

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {visible.map((job) => (
        <JobStatusRow
          key={job.id}
          job={job}
          onCancel={() => cancelJob.mutate(job.id)}
          cancelling={cancelJob.isPending && cancelJob.variables === job.id}
          onDismiss={() => setDismissed((prev) => new Set(prev).add(job.id))}
        />
      ))}
    </div>
  );
}

function JobStatusRow({
  job,
  onCancel,
  cancelling,
  onDismiss,
}: {
  job: JobView;
  onCancel: () => void;
  cancelling: boolean;
  onDismiss: () => void;
}) {
  if (job.status === "FAILED") {
    return (
      <div className="flex items-start justify-between gap-3 rounded-md border border-danger/30 bg-danger-light px-3 py-2 text-xs text-danger">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <div>
            <p className="font-medium">{JOB_KIND_LABELS[job.kind]} failed</p>
            <p>{job.error ?? "Something went wrong."}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="focus-ring -m-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md opacity-70 hover:opacity-100"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    );
  }

  const { message } = job.progress;
  const { percent, detail } = summarizeJobProgress(job.progress, job.status);

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-card-border bg-surface-2 px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          {JOB_KIND_LABELS[job.kind]}
        </span>
        <span className="ml-auto flex items-center gap-2">
          {percent !== null ? <span className="tabular-nums text-muted">{percent}%</span> : null}
        </span>
        <Button type="button" variant="ghost" size="sm" onClick={onCancel} loading={cancelling}>
          Cancel
        </Button>
      </div>
      <JobProgressBar percent={percent} label={`${JOB_KIND_LABELS[job.kind]} progress`} />
      {detail ? <p className="tabular-nums text-muted">{detail}</p> : null}
      {message ? <p className="text-muted">{message}</p> : null}
    </div>
  );
}
