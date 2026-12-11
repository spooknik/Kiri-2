"use client";

import { useState } from "react";
import { Bell, ChevronDown, ChevronUp, Loader2, WifiOff } from "lucide-react";
import { JOB_KIND_LABELS } from "@/components/jobs/job-labels";
import { JobProgressBar } from "@/components/jobs/job-progress-bar";
import { summarizeJobProgress } from "@/components/jobs/job-progress";
import { AppLink } from "@/components/shell/app-link";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/cn";
import type { NotificationView } from "@/lib/contracts";
import type { JobView } from "@/lib/contracts/content";
import { formatRelativeTime } from "@/lib/format";
import {
  getUnreadCount,
  useMarkNotificationsRead,
  useNotifications,
} from "@/hooks/use-notifications";
import { useActiveJobs } from "@/hooks/use-jobs";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { groupNotificationStacks, type NotificationStack } from "./group-notifications";

export type NotificationCenterProps = {
  /** Called after a notification is opened (used to close the bell's dialog/panel). */
  onNavigate?: () => void;
  /**
   * Hides the built-in "Notifications" heading — set this when the center is
   * already wrapped in a `Dialog` that renders its own title.
   */
  showHeading?: boolean;
  className?: string;
};

/**
 * Notification list content: running jobs ("In progress") on top, then
 * notifications stacked per series and grouped Today/Earlier, unread dot,
 * "Mark all read", "Load more", empty/error/offline states. Presentation-only — the
 * bell decides whether this renders inside a `Dialog` (mobile) or an
 * anchored panel (desktop).
 */
export function NotificationCenter({
  onNavigate,
  showHeading = true,
  className,
}: NotificationCenterProps) {
  const isOnline = useOnlineStatus();
  const { data, isLoading, isError, hasNextPage, isFetchingNextPage, fetchNextPage } =
    useNotifications();
  const markRead = useMarkNotificationsRead();
  const { jobs: activeJobs } = useActiveJobs();

  const items = data?.pages.flatMap((page) => page.items) ?? [];
  const unreadCount = getUnreadCount(data);
  const groups = groupNotificationStacks(items);

  /** Opening any entry of a stack reads the whole stack: it is one series. */
  function handleStackClick(stack: NotificationStack) {
    const unread = stack.items.filter((item) => !item.readAt).map((item) => item.id);
    if (unread.length > 0) {
      markRead.mutate({ ids: unread });
    }
    onNavigate?.();
  }

  return (
    <div className={cn("flex flex-col", className)}>
      <div className="flex items-center justify-between gap-3 border-b border-card-border px-4 py-3">
        {showHeading ? (
          <div>
            <p className="text-sm font-semibold text-foreground">Notifications</p>
            <p className="text-xs text-muted">
              {unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted">
            {unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}
          </p>
        )}
        {unreadCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => markRead.mutate({})}
            loading={markRead.isPending}
          >
            Mark all read
          </Button>
        ) : null}
      </div>

      {!isOnline ? (
        <p className="flex items-center gap-2 border-b border-card-border bg-warning-light px-4 py-2 text-xs text-warning">
          <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          You&apos;re offline. Showing the last notifications that were loaded.
        </p>
      ) : null}

      <div className="max-h-[70vh] overflow-y-auto">
        {activeJobs.length > 0 ? (
          <div className="border-b border-card-border">
            <p className="px-4 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-muted">
              In progress
            </p>
            {activeJobs.map((job) => (
              <ActiveJobRow key={job.id} job={job} onClick={() => onNavigate?.()} />
            ))}
          </div>
        ) : null}

        {isLoading ? (
          <div className="flex items-center justify-center py-10">
            <Spinner label="Loading notifications" />
          </div>
        ) : isError ? (
          <EmptyState
            icon={Bell}
            title="Couldn't load notifications"
            description="Try again in a moment."
          />
        ) : items.length === 0 ? (
          activeJobs.length > 0 ? null : (
            <EmptyState
              icon={Bell}
              title="No notifications yet"
              description="You're all caught up."
            />
          )
        ) : (
          groups.map((group) => (
            <div key={group.label}>
              <p className="px-4 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-muted">
                {group.label}
              </p>
              {group.stacks.map((stack) => (
                <NotificationStackRow
                  key={stack.key}
                  stack={stack}
                  onOpen={() => handleStackClick(stack)}
                />
              ))}
            </div>
          ))
        )}

        {hasNextPage ? (
          <div className="p-3">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="w-full"
              onClick={() => void fetchNextPage()}
              loading={isFetchingNextPage}
            >
              Load more
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A running/queued job: what, which series, how far. Links to the series. */
function ActiveJobRow({ job, onClick }: { job: JobView; onClick: () => void }) {
  const { percent, detail } = summarizeJobProgress(job.progress, job.status);
  const kindLabel = JOB_KIND_LABELS[job.kind];
  const content = (
    <div className="flex items-start gap-3">
      <Loader2
        className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-primary"
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-start justify-between gap-2">
          <p className="truncate text-sm font-medium text-foreground">
            {job.seriesTitle ?? kindLabel}
          </p>
          {percent !== null ? (
            <span className="shrink-0 text-[11px] tabular-nums text-muted">{percent}%</span>
          ) : null}
        </div>
        <JobProgressBar percent={percent} label={`${kindLabel} progress`} />
        <p className="text-xs tabular-nums text-muted">
          {job.seriesTitle ? `${kindLabel} · ` : ""}
          {detail ?? "Working…"}
        </p>
      </div>
    </div>
  );
  const className =
    "block w-full px-4 py-3 text-left transition-colors hover:bg-surface-2 border-t border-card-border first:border-t-0";
  return job.seriesId ? (
    <AppLink href={`/series/${job.seriesId}`} onClick={onClick} className={className}>
      {content}
    </AppLink>
  ) : (
    <div className={className}>{content}</div>
  );
}

/**
 * One series' notifications as a single entry: the newest on top, the rest
 * behind an "N more" toggle. Unread if any of them is.
 */
function NotificationStackRow({ stack, onOpen }: { stack: NotificationStack; onOpen: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [head, ...rest] = stack.items;
  if (!head) return null;
  const unread = stack.items.some((item) => !item.readAt);

  if (rest.length === 0) {
    return <NotificationRow item={head} unread={unread} onClick={onOpen} />;
  }

  return (
    <div className={cn("border-t border-card-border first:border-t-0", unread && "bg-primary/5")}>
      <NotificationRow item={head} unread={unread} onClick={onOpen} bordered={false} />
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="focus-ring -mt-1 flex w-full items-center gap-1 px-4 pb-2 pl-9 text-left text-[11px] font-medium text-primary hover:underline"
      >
        {expanded ? (
          <ChevronUp className="h-3 w-3" aria-hidden="true" />
        ) : (
          <ChevronDown className="h-3 w-3" aria-hidden="true" />
        )}
        {expanded ? "Hide" : `${rest.length} more`} from this series
      </button>
      {expanded ? (
        <div className="ml-9 mr-4 mb-2 border-l-2 border-card-border">
          {rest.map((item) => (
            <NotificationRow
              key={item.id}
              item={item}
              unread={!item.readAt}
              onClick={onOpen}
              bordered={false}
              compact
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function NotificationRow({
  item,
  unread,
  onClick,
  bordered = true,
  compact = false,
}: {
  item: NotificationView;
  unread: boolean;
  onClick: () => void;
  /** False inside a stack, which draws its own border and tint. */
  bordered?: boolean;
  /** An older entry shown inside an expanded stack. */
  compact?: boolean;
}) {
  const rowClassName = cn(
    "block w-full text-left transition-colors hover:bg-surface-2",
    compact ? "px-3 py-2" : "px-4 py-3",
    bordered && "border-t border-card-border first:border-t-0",
    bordered && unread && "bg-primary/5",
  );

  const content = (
    <div className="flex items-start gap-3">
      {compact ? null : (
        <span
          className={cn(
            "mt-1.5 h-2 w-2 shrink-0 rounded-full",
            unread ? "bg-primary" : "bg-transparent",
          )}
          aria-hidden="true"
        />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p className="text-sm font-medium text-foreground">{item.title}</p>
          <span className="shrink-0 text-[11px] text-muted">
            {formatRelativeTime(item.createdAt)}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-muted">{item.message}</p>
      </div>
    </div>
  );

  if (item.link) {
    return (
      <AppLink href={item.link} onClick={onClick} className={rowClassName}>
        {content}
      </AppLink>
    );
  }

  return (
    <button type="button" onClick={onClick} className={rowClassName}>
      {content}
    </button>
  );
}
