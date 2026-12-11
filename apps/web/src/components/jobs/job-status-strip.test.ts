// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { createElement } from "react";
import type { JobView } from "@/lib/contracts/content";
import { JobStatusStrip, visibleStatusJobs } from "./job-status-strip";

vi.mock("@/hooks/use-jobs", () => ({
  useCancelJob: () => ({ mutate: vi.fn(), isPending: false }),
}));

afterEach(() => {
  cleanup();
});

function makeJob(overrides: Partial<JobView> & { id: string }): JobView {
  return {
    kind: "SOURCE_SYNC",
    status: "SUCCEEDED",
    seriesId: "series-1",
    seriesTitle: "Series One",
    sourceId: "source-1",
    pluginId: "mangago",
    requestedBy: null,
    progress: {},
    result: null,
    attempt: 1,
    error: null,
    errorCode: null,
    startedAt: null,
    finishedAt: null,
    createdAt: "2026-12-11T08:00:00.000Z",
    updatedAt: "2026-12-11T08:00:00.000Z",
    ...overrides,
  };
}

describe("visibleStatusJobs", () => {
  it("hides NEEDS_CAPTURE failed jobs", () => {
    const jobs = [
      makeJob({
        id: "j1",
        status: "FAILED",
        errorCode: "NEEDS_CAPTURE",
        error: "Waiting for a capture",
      }),
    ];
    expect(visibleStatusJobs(jobs)).toEqual([]);
  });

  it("hides older failed jobs once a newer job of the same kind succeeded or is active", () => {
    const jobs = [
      makeJob({ id: "j3", status: "SUCCEEDED", createdAt: "2026-12-11T08:36:00.000Z" }),
      makeJob({
        id: "j2",
        status: "FAILED",
        errorCode: "NEEDS_CAPTURE",
        createdAt: "2026-12-11T08:29:00.000Z",
      }),
      makeJob({
        id: "j1",
        status: "FAILED",
        errorCode: "NEEDS_CREDENTIAL",
        error: "403 challenge",
        createdAt: "2026-12-10T19:57:00.000Z",
      }),
    ];
    expect(visibleStatusJobs(jobs)).toEqual([]);

    const withActive = [
      makeJob({ id: "j4", status: "RUNNING", createdAt: "2026-12-11T08:40:00.000Z" }),
      jobs[2]!,
    ];
    expect(visibleStatusJobs(withActive).map((j) => j.id)).toEqual(["j4"]);
  });

  it("shows only the latest failed job per kind, without hiding failures of other kinds", () => {
    const jobs = [
      makeJob({
        id: "sync-new",
        kind: "SOURCE_SYNC",
        status: "FAILED",
        errorCode: "NETWORK",
        error: "Newest sync error",
        createdAt: "2026-12-11T08:10:00.000Z",
      }),
      makeJob({
        id: "sync-old",
        kind: "SOURCE_SYNC",
        status: "FAILED",
        errorCode: "NETWORK",
        error: "Older sync error",
        createdAt: "2026-12-11T08:05:00.000Z",
      }),
      makeJob({
        id: "pdf-fail",
        kind: "PDF_IMPORT",
        status: "FAILED",
        errorCode: "PARSE",
        error: "Bad PDF",
        createdAt: "2026-12-11T08:00:00.000Z",
      }),
    ];
    expect(visibleStatusJobs(jobs).map((j) => j.id)).toEqual(["sync-new", "pdf-fail"]);
  });

  it("ignores cancelled runs when deciding whether a previous failure is still current", () => {
    const jobs = [
      makeJob({ id: "j2", status: "CANCELLED", createdAt: "2026-12-11T08:10:00.000Z" }),
      makeJob({
        id: "j1",
        status: "FAILED",
        errorCode: "NETWORK",
        error: "Timed out",
        createdAt: "2026-12-11T08:05:00.000Z",
      }),
    ];
    expect(visibleStatusJobs(jobs).map((j) => j.id)).toEqual(["j1"]);
  });
});

describe("JobStatusStrip", () => {
  it("renders nothing when only NEEDS_CAPTURE or superseded failed jobs exist", () => {
    const { container } = render(
      createElement(JobStatusStrip, {
        jobs: [
          makeJob({ id: "ok", status: "SUCCEEDED", createdAt: "2026-12-11T08:36:00.000Z" }),
          makeJob({
            id: "old-fail",
            status: "FAILED",
            errorCode: "NEEDS_CREDENTIAL",
            error: "403 challenge",
            createdAt: "2026-12-10T19:57:00.000Z",
          }),
        ],
      }),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the latest genuine failure and lets the user dismiss it", () => {
    render(
      createElement(JobStatusStrip, {
        jobs: [
          makeJob({
            id: "fail-1",
            status: "FAILED",
            errorCode: "NETWORK",
            error: "Connection reset",
            createdAt: "2026-12-11T08:36:00.000Z",
          }),
        ],
      }),
    );
    expect(screen.getByText("Connection reset")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Connection reset")).not.toBeInTheDocument();
  });
});
