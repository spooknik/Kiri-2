import { cn } from "@/lib/cn";

/** Thin progress bar; `percent` null renders a pulsing (indeterminate) bar. */
export function JobProgressBar({
  percent,
  label,
  className,
  trackClassName = "bg-card-border",
}: {
  percent: number | null;
  /** Accessible name, e.g. "Source sync progress". */
  label: string;
  className?: string;
  trackClassName?: string;
}) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent === null ? {} : { "aria-valuenow": percent })}
      className={cn("h-1.5 w-full overflow-hidden rounded-full", trackClassName, className)}
    >
      {percent === null ? (
        <div className="h-full w-1/3 animate-pulse rounded-full bg-primary/60" />
      ) : (
        <div
          className="h-full rounded-full bg-primary transition-all"
          style={{ width: `${percent}%` }}
        />
      )}
    </div>
  );
}
