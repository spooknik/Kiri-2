"use client";

import { useEffect, useRef, type MouseEvent } from "react";
import { useToast } from "@/components/ui";
import { useProfile, useUpdateProfile } from "@/hooks/use-profile";
import { cn } from "@/lib/cn";
import { AppLink } from "./app-link";
import { PixelFrog } from "./pixel-frog";

const LONG_PRESS_MS = 600;

export type MascotLinkProps = {
  subtitle: string;
};

/**
 * The header's home link. A tap goes home; a long press flips the profile's
 * "Show adult content" preference (the same one the Profile page's switch
 * writes), so adult series disappear from the library server-side.
 */
export function MascotLink({ subtitle }: MascotLinkProps) {
  const profile = useProfile();
  const updateProfile = useUpdateProfile();
  const { toast } = useToast();
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didToggle = useRef(false);

  // Show the new state while the PATCH is in flight.
  const spicy =
    (updateProfile.isPending ? updateProfile.variables?.showAdult : undefined) ??
    profile.data?.showAdult ??
    false;

  function toggle() {
    // Without the current value (offline, still loading) there is nothing to flip.
    if (!profile.data || updateProfile.isPending) return;
    navigator.vibrate?.(30);
    updateProfile.mutate(
      { showAdult: !profile.data.showAdult },
      {
        onError: (error) =>
          toast({
            title: "Couldn't change adult content",
            description: error.message,
            tone: "danger",
          }),
      },
    );
  }

  function startPress() {
    didToggle.current = false;
    endPress();
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null;
      didToggle.current = true;
      toggle();
    }, LONG_PRESS_MS);
  }

  function endPress() {
    if (pressTimer.current) {
      clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  }

  useEffect(() => () => endPress(), []);

  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    // The press that toggled must not also navigate home.
    if (didToggle.current) {
      event.preventDefault();
      didToggle.current = false;
    }
  }

  return (
    <AppLink
      href="/"
      className="focus-ring group flex min-w-0 select-none items-center gap-2.5 rounded-md"
      aria-label="Kiri home"
      onClick={handleClick}
      onPointerDown={startPress}
      onPointerUp={endPress}
      onPointerLeave={endPress}
      onPointerCancel={endPress}
      onContextMenu={(event) => event.preventDefault()}
      style={{ WebkitTouchCallout: "none" }}
    >
      <span
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border transition-all duration-150 group-hover:-translate-y-0.5 group-active:scale-95",
          spicy
            ? "border-danger/40 bg-danger-light shadow-sm shadow-danger/20"
            : "border-card-border bg-surface-2/80",
        )}
      >
        <PixelFrog spicy={spicy} className="h-9 w-9" />
      </span>
      <span className="min-w-0">
        <span className="block text-lg font-bold leading-tight tracking-tight text-foreground">
          Kiri
        </span>
        <span
          className={cn(
            "block truncate text-[11px] leading-tight transition-colors",
            spicy ? "font-medium text-danger" : "text-muted",
          )}
        >
          {spicy ? "🌶️ Spicy mode" : subtitle}
        </span>
      </span>
    </AppLink>
  );
}
