import type { NotificationView } from "@/lib/contracts";

export interface NotificationGroup {
  label: "Today" | "Earlier";
  items: NotificationView[];
}

/**
 * Splits a list of notifications (assumed already sorted newest-first) into
 * "Today" / "Earlier" buckets, dropping empty buckets. "Today" is the local
 * calendar day.
 */
export function groupNotificationsByDay(items: NotificationView[]): NotificationGroup[] {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const today: NotificationView[] = [];
  const earlier: NotificationView[] = [];

  for (const item of items) {
    const created = new Date(item.createdAt);
    if (!Number.isNaN(created.getTime()) && created >= todayStart) {
      today.push(item);
    } else {
      earlier.push(item);
    }
  }

  const groups: NotificationGroup[] = [];
  if (today.length > 0) groups.push({ label: "Today", items: today });
  if (earlier.length > 0) groups.push({ label: "Earlier", items: earlier });
  return groups;
}

/**
 * Notifications about one series, newest first. A notification with no
 * series is a stack of one.
 */
export interface NotificationStack {
  key: string;
  items: NotificationView[];
}

export interface NotificationStackGroup {
  label: NotificationGroup["label"];
  stacks: NotificationStack[];
}

/**
 * One stack per series across everything loaded (so a series that synced
 * three times today, or got a sync summary and a failure, shows as one entry),
 * then bucketed into Today/Earlier by each stack's newest notification.
 * Input is assumed newest-first; stacks keep that order.
 */
export function groupNotificationStacks(items: NotificationView[]): NotificationStackGroup[] {
  const stacks: NotificationStack[] = [];
  const bySeries = new Map<string, NotificationStack>();
  for (const item of items) {
    if (item.seriesId) {
      const existing = bySeries.get(item.seriesId);
      if (existing) {
        existing.items.push(item);
        continue;
      }
      const stack = { key: `series:${item.seriesId}`, items: [item] };
      bySeries.set(item.seriesId, stack);
      stacks.push(stack);
    } else {
      stacks.push({ key: item.id, items: [item] });
    }
  }

  const heads = new Map(stacks.map((stack) => [stack.items[0] as NotificationView, stack]));
  return groupNotificationsByDay(stacks.map((stack) => stack.items[0] as NotificationView)).map(
    (group) => ({
      label: group.label,
      stacks: group.items.map((head) => heads.get(head) as NotificationStack),
    }),
  );
}
