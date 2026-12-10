// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NoteThread, NoteView } from "@/lib/contracts/notes";
import { NoteMarkers } from "./note-markers";

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock("@/lib/api-client", () => ({
  api: { get: apiGet, post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  apiFetch: vi.fn(),
  ApiClientError: class ApiClientError extends Error {},
}));

const SERIES_ID = "11111111-1111-4111-8111-111111111111";

function makePinnedNote(overrides: Partial<NoteView> = {}): NoteView {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    seriesId: SERIES_ID,
    chapterId: "33333333-3333-4333-8333-333333333333",
    chapter: null,
    pageIndex: 79,
    pinX: 0.2,
    pinY: 0.6,
    body: "Hello from this panel",
    author: { id: "u1", displayName: "spook" },
    parentId: null,
    isSpoiler: false,
    hidden: false,
    replyCount: 0,
    canEdit: true,
    editedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function StatefulMarkers({
  notes,
  onOpenNote,
  onOpenPage = vi.fn(),
}: {
  notes: NoteView[];
  onOpenNote: (note: NoteView) => void;
  onOpenPage?: () => void;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  return (
    <NoteMarkers
      notes={notes}
      activeNoteId={activeId}
      onTogglePin={(note) => setActiveId((prev) => (prev === note.id ? null : note.id))}
      onCloseBubble={() => setActiveId(null)}
      onOpenNote={(note) => {
        setActiveId(null);
        onOpenNote(note);
      }}
      onOpenPage={onOpenPage}
    />
  );
}

beforeEach(() => {
  apiGet.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("NoteMarkers pin speech bubble", () => {
  it("opens a compact bubble on pin click instead of the full dialog, and escalates on Reply", () => {
    const note = makePinnedNote();
    const onOpenNote = vi.fn();

    render(
      <Wrapper>
        <StatefulMarkers notes={[note]} onOpenNote={onOpenNote} />
      </Wrapper>,
    );

    expect(screen.queryByTestId("note-pin-bubble")).toBeNull();

    // Clicking the pin opens the floating bubble, NOT the full Notes panel.
    fireEvent.click(screen.getByTestId("note-pin"));
    expect(onOpenNote).not.toHaveBeenCalled();

    const bubble = screen.getByTestId("note-pin-bubble");
    expect(bubble.textContent).toContain("spook");
    expect(bubble.textContent).toContain("Hello from this panel");
    expect(bubble.textContent).toContain("Reply");

    // Clicking Reply escalates to the full Notes panel focused on this note.
    fireEvent.click(screen.getByTestId("pin-bubble-open-thread"));
    expect(onOpenNote).toHaveBeenCalledWith(note);
    expect(screen.queryByTestId("note-pin-bubble")).toBeNull();
  });

  it("toggles closed when clicking the same pin again or the close button", () => {
    const note = makePinnedNote({ replyCount: 3 });

    render(
      <Wrapper>
        <StatefulMarkers notes={[note]} onOpenNote={vi.fn()} />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("note-pin"));
    expect(screen.getByTestId("pin-bubble-open-thread").textContent).toContain("3 replies");

    fireEvent.click(screen.getByLabelText("Close note"));
    expect(screen.queryByTestId("note-pin-bubble")).toBeNull();

    fireEvent.click(screen.getByTestId("note-pin"));
    expect(screen.queryByTestId("note-pin-bubble")).not.toBeNull();

    fireEvent.click(screen.getByTestId("note-pin"));
    expect(screen.queryByTestId("note-pin-bubble")).toBeNull();
  });

  it("reveals a spoiler-gated pinned note inline inside the bubble", async () => {
    const gated = makePinnedNote({ hidden: true, isSpoiler: true, body: "" });
    const revealed: NoteThread = {
      note: makePinnedNote({ hidden: false, isSpoiler: true, body: "Secret plot twist" }),
      replies: [],
    };
    apiGet.mockResolvedValue(revealed);

    render(
      <Wrapper>
        <StatefulMarkers notes={[gated]} onOpenNote={vi.fn()} />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("note-pin"));
    fireEvent.click(screen.getByTestId("spoiler-shield"));

    await waitFor(() => {
      expect(screen.queryByText("Secret plot twist")).not.toBeNull();
    });
    expect(apiGet).toHaveBeenCalledWith(`/api/notes/${gated.id}`, { query: { reveal: 1 } });
  });

  it("stops pointer and click propagation so interacting with the bubble does not toggle reader chrome", () => {
    const note = makePinnedNote();
    const onParentClick = vi.fn();
    const onParentPointerDown = vi.fn();

    render(
      <Wrapper>
        <div onClick={onParentClick} onPointerDown={onParentPointerDown}>
          <StatefulMarkers notes={[note]} onOpenNote={vi.fn()} />
        </div>
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("note-pin"));
    const bubble = screen.getByTestId("note-pin-bubble");
    fireEvent.pointerDown(bubble);
    fireEvent.click(bubble);

    expect(onParentClick).not.toHaveBeenCalled();
    expect(onParentPointerDown).not.toHaveBeenCalled();
  });
});
