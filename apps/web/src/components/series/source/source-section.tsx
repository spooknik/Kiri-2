"use client";

/**
 * Content-source section of the series page. Replaces the Phase-4 stub.
 * Drives the whole series ↔ plugin lifecycle: UNCONFIGURED → connect a URL,
 * NEEDS_PLUGIN → explain + point at Admin → Plugins, PENDING/RUNNING →
 * inline job progress, READY → sync/verify/auto-sync/cookie management,
 * FAILED → error + (when `lastErrorCode === "NEEDS_CREDENTIAL"`) the cookie
 * paste/extension card. Members (`canEdit: false`) get a one-line read-only
 * status.
 */
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Cookie,
  ExternalLink,
  Globe,
  Link2,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { AppLink } from "@/components/shell/app-link";
import { JobStatusStrip } from "@/components/jobs/job-status-strip";
import { Badge, Button, Card, Skeleton, useToast } from "@/components/ui";
import { ConfirmDialog } from "@/components/series/confirm-dialog";
import { useSeriesJobs } from "@/hooks/use-jobs";
import { useProfile } from "@/hooks/use-profile";
import {
  useClearSourceCredential,
  useRequestSync,
  useSource,
  useUnbindSource,
  useUpdateSource,
} from "@/hooks/use-source";
import { contentQueryKeys } from "@/lib/content-query-keys";
import type { AutoSyncMode, SourceCaptureView, SourceView } from "@/lib/contracts/plugins";
import { formatRelativeTime } from "@/lib/format";
import { AutoSyncSelect } from "./auto-sync-select";
import { ConfigureSourceDialog } from "./configure-source-dialog";
import { CredentialDialog } from "./credential-dialog";

export interface SourceSectionProps {
  seriesId: string;
  canEdit: boolean;
}

const AWAITING_PREVIEW_COUNT = 10;

function isSafeHttpUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

function readOnlyStatusLine(data: SourceView): string {
  switch (data.status) {
    case "UNCONFIGURED":
      return "No source connected.";
    case "NEEDS_PLUGIN":
      return "Needs a plugin that isn't installed on this instance.";
    case "PENDING":
      if (data.lastErrorCode === "NEEDS_CAPTURE") {
        return "Waiting for this series page to be opened in a desktop browser with the Kiri Browser Bridge extension.";
      }
      if (data.capture?.syncScheduled) {
        return "Page captured — sync starting shortly…";
      }
      return "Sync queued…";
    case "RUNNING":
      return "Syncing…";
    case "READY": {
      const base = data.lastSyncedAt
        ? `Synced ${formatRelativeTime(data.lastSyncedAt)}.`
        : "Connected.";
      if (data.capture && data.capture.awaitingCount > 0) {
        const count = data.capture.awaitingCount;
        return `${base} ${count} chapter${count === 1 ? "" : "s"} waiting for capture.`;
      }
      return base;
    }
    case "FAILED":
      return data.lastError ?? "The last sync failed.";
    default:
      return "";
  }
}

/** Capture mode: when the series page was last captured, plus a link to open it. */
function CaptureSummary({
  capture,
  siteName,
  seriesOpenUrl,
}: {
  capture: SourceCaptureView;
  siteName: string;
  seriesOpenUrl: string | null;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <span>
        {capture.seriesCapturedAt
          ? `Last captured: series page ${formatRelativeTime(capture.seriesCapturedAt)}`
          : "Series page not captured yet — open it in your desktop browser with the extension to check for new chapters."}
      </span>
      {seriesOpenUrl ? (
        <a
          href={seriesOpenUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
        >
          Open on {siteName} <ExternalLink className="h-3 w-3" aria-hidden="true" />
        </a>
      ) : null}
    </div>
  );
}

/**
 * Capture mode: "N chapters waiting for capture" as plain links the user
 * clicks through (docs/CAPTURE-MODE.md §3 — nothing opens tabs by itself).
 */
function AwaitingCaptureList({
  capture,
  isAdmin,
}: {
  capture: SourceCaptureView;
  isAdmin: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  if (capture.awaitingCount === 0) return null;
  const links = capture.awaiting.filter((item) => isSafeHttpUrl(item.url));
  const visible = showAll ? links : links.slice(0, AWAITING_PREVIEW_COUNT);
  return (
    <div className="flex flex-col gap-2 rounded-md border border-card-border bg-surface-2 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Globe className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          {capture.awaitingCount} chapter
          {capture.awaitingCount === 1 ? "" : "s"} waiting for capture
        </p>
        {isAdmin ? (
          <AppLink
            href="/admin/plugins#extension-setup"
            className="text-xs text-primary hover:underline"
          >
            Extension setup
          </AppLink>
        ) : null}
      </div>
      <p className="text-xs text-muted">
        Open these links in a desktop browser with the Kiri Browser Bridge extension — Kiri will
        download them automatically. Mobile browsers aren&apos;t supported.
      </p>
      {visible.length > 0 ? (
        <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto text-xs">
          {visible.map((chapter) => (
            <li key={chapter.chapterId}>
              <a
                href={chapter.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                <span>
                  {chapter.number !== null ? `Ch. ${chapter.number} · ` : ""}
                  {chapter.title}
                </span>
                <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {links.length > AWAITING_PREVIEW_COUNT ? (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="focus-ring self-start text-xs font-medium text-primary hover:underline"
        >
          {showAll ? "Show fewer" : `Show all ${links.length}`}
        </button>
      ) : null}
      {capture.awaitingCount > capture.awaiting.length ? (
        <p className="text-xs text-muted">
          Showing the first {capture.awaiting.length} waiting chapters.
        </p>
      ) : null}
    </div>
  );
}

export function SourceSection({ seriesId, canEdit }: SourceSectionProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const profile = useProfile();
  const { data, isPending, isError, error } = useSource(seriesId);
  const seriesJobs = useSeriesJobs(seriesId);
  const updateSource = useUpdateSource(seriesId);
  const requestSync = useRequestSync(seriesId);
  const unbindSource = useUnbindSource(seriesId);
  const clearCredential = useClearSourceCredential(seriesId);

  const [configureOpen, setConfigureOpen] = useState(false);
  const [credentialOpen, setCredentialOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);

  // Once a sync/verify job that was active finishes, the chapter list it
  // just wrote to is stale — refresh it. `useSource` itself only owns the
  // `source` cache; `contentQueryKeys.chapters` belongs to the content
  // phase's `useChapters`.
  const wasActive = useRef(false);
  useEffect(() => {
    if (!data) return;
    const active =
      data.status === "RUNNING" ||
      Boolean(data.activeJobId) ||
      Boolean(data.capture?.syncScheduled) ||
      (data.status === "PENDING" && data.lastErrorCode !== "NEEDS_CAPTURE");
    if (wasActive.current && !active) {
      void queryClient.invalidateQueries({ queryKey: contentQueryKeys.chapters(seriesId) });
    }
    wasActive.current = active;
  }, [data, queryClient, seriesId]);

  if (isPending) {
    return (
      <Card className="flex flex-col gap-3 p-4">
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-9 w-full" />
      </Card>
    );
  }

  if (isError || !data) {
    return (
      <Card className="p-4">
        <p className="text-sm text-danger">Couldn&apos;t load the source. {error?.message}</p>
      </Card>
    );
  }

  if (!canEdit) {
    // Anyone can help capture: the waiting chapters stay plain links here too.
    // Capture detail fields (last captured, pending counts) may be null for
    // viewers who can't edit, so only the list is shown.
    return (
      <Card className="flex flex-col gap-3 p-4">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Source</h2>
          <p className="mt-1 text-xs text-muted">{readOnlyStatusLine(data)}</p>
        </div>
        {data.plugin?.capture && data.capture ? (
          <AwaitingCaptureList capture={data.capture} isAdmin={profile.data?.role === "admin"} />
        ) : null}
      </Card>
    );
  }

  const jobs = (seriesJobs.data?.pages.flatMap((page) => page.items) ?? []).filter(
    (job) => job.kind === "SOURCE_SYNC" || job.kind === "SOURCE_VERIFY",
  );
  const jobActive = jobs.some((job) => job.status === "QUEUED" || job.status === "RUNNING");
  const isAdmin = profile.data?.role === "admin";
  const isCapture = Boolean(data.plugin?.capture);
  const needsSeriesCapture = data.status === "PENDING" && data.lastErrorCode === "NEEDS_CAPTURE";
  const siteName = data.plugin?.name ?? "site";
  const seriesOpenUrl = isSafeHttpUrl(data.capture?.seriesUrl)
    ? data.capture.seriesUrl
    : isSafeHttpUrl(data.normalizedUrl)
      ? data.normalizedUrl
      : null;
  // Defensive: capture detail fields may be omitted (null) for some viewers.
  const capturedPendingCount = data.capture?.capturedPendingCount ?? 0;

  function handleSync(kind: "sync" | "verify") {
    requestSync.mutate(
      { kind },
      {
        onError: (err) =>
          toast({ title: "Couldn't start sync", description: err.message, tone: "danger" }),
      },
    );
  }

  function handleAutoSyncChange(mode: AutoSyncMode, intervalMinutes: number | null) {
    updateSource.mutate(
      { autoSyncMode: mode, autoSyncIntervalMinutes: intervalMinutes },
      {
        onError: (err) =>
          toast({ title: "Couldn't update auto-sync", description: err.message, tone: "danger" }),
      },
    );
  }

  function handleDisconnect() {
    unbindSource.mutate(undefined, {
      onSuccess: () => {
        toast({ title: "Source disconnected", tone: "success" });
        setDisconnectOpen(false);
      },
      onError: (err) => {
        toast({ title: "Couldn't disconnect source", description: err.message, tone: "danger" });
        setDisconnectOpen(false);
      },
    });
  }

  function handleRemoveCredentialQuick() {
    clearCredential.mutate(undefined, {
      onSuccess: () => toast({ title: "Cookie removed", tone: "success" }),
      onError: (err) =>
        toast({ title: "Couldn't remove cookie", description: err.message, tone: "danger" }),
    });
  }

  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">Source</h2>
        {data.status !== "UNCONFIGURED" ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-danger"
            onClick={() => setDisconnectOpen(true)}
          >
            Disconnect
          </Button>
        ) : null}
      </div>

      {data.status === "UNCONFIGURED" ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted">This series has no content source connected.</p>
          <Button
            type="button"
            size="sm"
            className="self-start"
            onClick={() => setConfigureOpen(true)}
          >
            <Link2 className="h-4 w-4" aria-hidden="true" /> Connect a source
          </Button>
        </div>
      ) : null}

      {data.status === "NEEDS_PLUGIN" ? (
        <div className="rounded-md border border-warning/30 bg-warning-light p-3 text-sm text-warning">
          <p>
            {data.v1Site
              ? `This series came from Kiri 1.x's "${data.v1Site}" site, which needs a plugin installed to keep syncing.`
              : "This series needs a plugin that isn't installed on this instance."}
          </p>
          <p className="mt-1 text-xs">
            {isAdmin ? (
              <>
                Install it under{" "}
                <AppLink href="/admin/plugins" className="underline">
                  Admin → Plugins
                </AppLink>
                .
              </>
            ) : (
              "Ask an admin to install it under Admin → Plugins."
            )}
          </p>
        </div>
      ) : null}

      {needsSeriesCapture ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-md border border-primary/30 bg-primary-light p-3 text-sm text-foreground">
            <p className="flex items-center gap-1.5 font-medium text-primary">
              <Globe className="h-4 w-4 shrink-0" aria-hidden="true" /> Open this series in your
              browser
            </p>
            <p className="mt-1 text-xs text-muted">
              {data.plugin?.name ?? "This site"} requires pages to be opened in a desktop browser
              with the Kiri Browser Bridge extension installed. Open the series page once so Kiri
              can read its chapter list. Mobile browsers aren&apos;t supported.
            </p>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {seriesOpenUrl ? (
                <a
                  href={seriesOpenUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="focus-ring inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-white hover:bg-primary/90"
                >
                  Open on {siteName} <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => handleSync("sync")}
                disabled={jobActive}
                loading={requestSync.isPending && requestSync.variables?.kind === "sync"}
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" /> Sync now
              </Button>
              {isAdmin ? (
                <Button href="/admin/plugins#extension-setup" variant="ghost" size="sm">
                  Extension setup
                </Button>
              ) : (
                <span className="text-xs text-muted">
                  Ask an admin for Browser Bridge extension setup.
                </span>
              )}
            </div>
          </div>
          {jobActive ? <JobStatusStrip jobs={jobs} /> : null}
        </div>
      ) : null}

      {(data.status === "PENDING" && !needsSeriesCapture) || data.status === "RUNNING" ? (
        <div className="flex flex-col gap-2">
          <p className="text-xs text-muted">
            {data.status === "RUNNING"
              ? "Syncing…"
              : data.capture?.syncScheduled && !jobActive
                ? "Page captured — sync starting shortly…"
                : "Sync queued…"}
          </p>
          <JobStatusStrip jobs={jobs} />
        </div>
      ) : null}

      {data.status === "READY" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <p className="flex items-center gap-1.5 text-xs text-muted">
              <ShieldCheck className="h-3.5 w-3.5 text-success" aria-hidden="true" />
              {data.plugin ? `${data.plugin.name} · ` : ""}
              Synced {data.lastSyncedAt ? formatRelativeTime(data.lastSyncedAt) : "never"}
            </p>
            {isCapture && data.capture ? (
              <CaptureSummary
                capture={data.capture}
                siteName={siteName}
                seriesOpenUrl={seriesOpenUrl}
              />
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => handleSync("sync")}
              disabled={jobActive}
              loading={requestSync.isPending && requestSync.variables?.kind === "sync"}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" /> Sync now
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => handleSync("verify")}
              disabled={jobActive}
              loading={requestSync.isPending && requestSync.variables?.kind === "verify"}
            >
              Verify
            </Button>
          </div>
          {isCapture ? (
            <p className="text-xs text-muted">
              Syncs automatically when you open pages in a desktop browser with the Browser Bridge
              extension.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground">Auto-sync</span>
              <AutoSyncSelect
                mode={data.autoSyncMode}
                intervalMinutes={data.autoSyncIntervalMinutes}
                disabled={updateSource.isPending}
                onChange={handleAutoSyncChange}
              />
            </div>
          )}
          {isCapture && (capturedPendingCount > 0 || data.capture?.syncScheduled) ? (
            <p className="text-xs text-primary">
              {capturedPendingCount > 0
                ? `${capturedPendingCount} captured chapter${capturedPendingCount === 1 ? "" : "s"} waiting for the next sync…`
                : "New capture received — sync starting shortly…"}
            </p>
          ) : null}
          {isCapture && data.capture ? (
            <AwaitingCaptureList capture={data.capture} isAdmin={isAdmin} />
          ) : null}
          {data.plugin?.needsCookie ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-surface-2 px-3 py-2 text-xs text-muted">
              <span className="flex items-center gap-1.5">
                <Cookie className="h-3.5 w-3.5" aria-hidden="true" />
                {data.hasSeriesCookie ? (
                  <>
                    Series cookie set
                    {data.cookieUpdatedAt ? ` (${formatRelativeTime(data.cookieUpdatedAt)})` : ""}
                  </>
                ) : data.hasPluginCredential ? (
                  "Using the extension's shared cookie for this site"
                ) : (
                  "No cookie set"
                )}
              </span>
              <span className="flex items-center gap-2">
                {data.hasSeriesCookie ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={handleRemoveCredentialQuick}
                    loading={clearCredential.isPending}
                  >
                    Remove cookie
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setCredentialOpen(true)}
                >
                  {data.hasSeriesCookie ? "Update cookie" : "Paste cookie"}
                </Button>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {data.status === "FAILED" ? (
        <div className="flex flex-col gap-3">
          <p className="flex items-start gap-1.5 rounded-md bg-danger-light p-3 text-sm text-danger">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {data.lastError ?? "The last sync failed."}
            {data.lastErrorCode ? (
              <Badge tone="danger" className="ml-1">
                {data.lastErrorCode}
              </Badge>
            ) : null}
          </p>
          {data.lastErrorCode === "NEEDS_CREDENTIAL" ? (
            <div className="rounded-md border border-warning/30 bg-warning-light p-3 text-sm">
              <p className="flex items-center gap-1.5 font-medium text-warning">
                <Cookie className="h-4 w-4" aria-hidden="true" /> This site needs a browser cookie
              </p>
              <p className="mt-1 text-xs text-warning">
                Paste a cookie captured after solving the site&apos;s challenge in your browser, or
                use the Kiri Browser Bridge extension.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button type="button" size="sm" onClick={() => setCredentialOpen(true)}>
                  Paste cookie
                </Button>
                {isAdmin ? (
                  <Button href="/admin/plugins#extension-setup" variant="secondary" size="sm">
                    Use the Browser Bridge extension
                  </Button>
                ) : (
                  <span className="flex items-center text-xs text-warning">
                    Ask an admin to set up the Browser Bridge extension.
                  </span>
                )}
              </div>
            </div>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="self-start"
            onClick={() => handleSync("sync")}
            loading={requestSync.isPending}
            disabled={jobActive}
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" /> Retry sync
          </Button>
          {isCapture && data.capture ? (
            <>
              <CaptureSummary
                capture={data.capture}
                siteName={siteName}
                seriesOpenUrl={seriesOpenUrl}
              />
              <AwaitingCaptureList capture={data.capture} isAdmin={isAdmin} />
            </>
          ) : null}
        </div>
      ) : null}

      <ConfigureSourceDialog
        open={configureOpen}
        onClose={() => setConfigureOpen(false)}
        seriesId={seriesId}
      />
      <CredentialDialog
        open={credentialOpen}
        onClose={() => setCredentialOpen(false)}
        seriesId={seriesId}
        hasSeriesCookie={data.hasSeriesCookie}
      />
      <ConfirmDialog
        open={disconnectOpen}
        onClose={() => setDisconnectOpen(false)}
        onConfirm={handleDisconnect}
        title="Disconnect source?"
        description="Chapters already downloaded stay in the library. You can reconnect a source later."
        confirmLabel="Disconnect"
        loading={unbindSource.isPending}
      />
    </Card>
  );
}
