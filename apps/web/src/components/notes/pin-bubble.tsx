"use client";

/**
 * Compact floating speech bubble anchored to a pinned note marker on a reader
 * page. Lets the reader glance at a pin's comment (including revealing a
 * spoiler-gated note inline) without covering the page in the full Notes
 * dialog; replying, editing or reading the full thread escalates to the panel
 * in one tap.
 */
import { useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { MessageSquare, Pencil, Reply, X } from "lucide-react";
import { SpoilerShield } from "@/components/notes/spoiler-shield";
import { Badge } from "@/components/ui";
import { useNoteThread, type LocalNoteView } from "@/hooks/use-notes";
import { cn } from "@/lib/cn";
import { formatRelativeTime } from "@/lib/format";

export interface PinBubbleProps {
  note: LocalNoteView;
  onClose: () => void;
  /** Opens the full Notes panel focused on this note's thread. */
  onOpenThread: (note: LocalNoteView) => void;
}

function stopEvent(event: PointerEvent | MouseEvent): void {
  event.stopPropagation();
}

export function PinBubble({ note, onClose, onOpenThread }: PinBubbleProps) {
  const [revealed, setRevealed] = useState(false);
  const revealQuery = useNoteThread(note.id, true, revealed);

  const revealedBody = revealed ? (revealQuery.data?.note.body ?? null) : null;
  const deleted = !note.hidden && note.body === "";
  const gated = note.hidden && note.body === "" && revealedBody === null;
  const body = note.body !== "" ? note.body : (revealedBody ?? "");

  const x = note.pinX ?? 0.5;
  const y = note.pinY ?? 0.5;
  const placeAbove = y > 0.5;
  const align: "left" | "center" | "right" = x < 0.35 ? "left" : x > 0.65 ? "right" : "center";

  const style: CSSProperties = {};
  if (placeAbove) {
    style.bottom = `calc(${(1 - y) * 100}% + 22px)`;
  } else {
    style.top = `calc(${y * 100}% + 22px)`;
  }
  if (align === "left") {
    style.left = `max(8px, calc(${x * 100}% - 24px))`;
  } else if (align === "right") {
    style.right = `max(8px, calc(${(1 - x) * 100}% - 24px))`;
  } else {
    style.left = `${x * 100}%`;
  }

  return (
    <div
      role="dialog"
      aria-label={`Note by ${note.author.displayName}`}
      data-testid="note-pin-bubble"
      data-note-id={note.id}
      style={style}
      onPointerDown={stopEvent}
      onPointerUp={stopEvent}
      onClick={stopEvent}
      className={cn(
        "pointer-events-auto absolute z-30 w-64 max-w-[calc(100%-16px)] rounded-xl border border-card-border bg-card/95 p-3 text-left text-foreground shadow-2xl backdrop-blur-md",
        align === "center" && "-translate-x-1/2",
      )}
    >
      {/* Speech-bubble tail pointing back toward the pin marker. */}
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute h-2.5 w-2.5 rotate-45 bg-card/95",
          placeAbove
            ? "-bottom-[6px] border-b border-r border-card-border"
            : "-top-[6px] border-l border-t border-card-border",
          align === "left" && "left-5",
          align === "right" && "right-5",
          align === "center" && "left-1/2 -translate-x-1/2",
        )}
      />

      <header className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted">
          <span className="truncate font-semibold text-foreground">{note.author.displayName}</span>
          <time dateTime={note.createdAt} className="shrink-0">
            {formatRelativeTime(note.createdAt)}
          </time>
          {note.editedAt ? <span className="shrink-0">· edited</span> : null}
          {note.pending ? (
            <Badge tone="warning" className="text-[10px]">
              Pending
            </Badge>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close note"
          className="focus-ring -mr-1 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </header>

      <div className="mt-1.5 max-h-40 overflow-y-auto text-sm leading-snug">
        {deleted ? (
          <p className="italic text-muted">This note was deleted.</p>
        ) : gated ? (
          <SpoilerShield
            reason={note.isSpoiler ? "spoiler" : "progress"}
            revealing={revealQuery.isFetching}
            onReveal={() => {
              if (revealed && revealQuery.isError) {
                void revealQuery.refetch();
              } else {
                setRevealed(true);
              }
            }}
          />
        ) : (
          <p className="whitespace-pre-wrap break-words text-foreground">{body}</p>
        )}
      </div>

      {deleted ? null : (
        <footer className="mt-2.5 flex items-center justify-between gap-2 border-t border-card-border/70 pt-2">
          <button
            type="button"
            data-testid="pin-bubble-open-thread"
            onClick={() => onOpenThread(note)}
            className="focus-ring inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary-light"
          >
            {note.replyCount > 0 ? (
              <>
                <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                {note.replyCount} {note.replyCount === 1 ? "reply" : "replies"} · Open thread
              </>
            ) : (
              <>
                <Reply className="h-3.5 w-3.5" aria-hidden="true" />
                Reply
              </>
            )}
          </button>

          {note.canEdit && !note.pending ? (
            <button
              type="button"
              onClick={() => onOpenThread(note)}
              aria-label="Edit or delete note in panel"
              className="focus-ring inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
            >
              <Pencil className="h-3 w-3" aria-hidden="true" />
              Edit
            </button>
          ) : null}
        </footer>
      )}
    </div>
  );
}
