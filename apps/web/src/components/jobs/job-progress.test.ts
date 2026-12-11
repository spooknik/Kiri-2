import { describe, expect, it } from "vitest";
import { summarizeJobProgress } from "./job-progress";

describe("summarizeJobProgress", () => {
  it("counts chapters across the run and pages within the current one", () => {
    expect(
      summarizeJobProgress({
        phase: "page",
        current: 5,
        total: 10,
        chapterCurrent: 3,
        chapterTotal: 66,
      }),
    ).toEqual({ percent: 4, detail: "Chapter 3 of 66 · page 5/10" });
  });

  it("starts a chapter at its share of the run", () => {
    expect(
      summarizeJobProgress({
        phase: "chapter",
        current: 2,
        total: 4,
        chapterCurrent: 2,
        chapterTotal: 4,
      }),
    ).toEqual({ percent: 25, detail: "Chapter 2 of 4" });
  });

  it("says a queued job is waiting, with no bar value", () => {
    expect(summarizeJobProgress({}, "QUEUED")).toEqual({
      percent: null,
      detail: "Waiting to start…",
    });
  });

  it("names the early phases without a fake percentage", () => {
    expect(summarizeJobProgress({ phase: "resolve", current: 0, total: 1 }).percent).toBeNull();
    expect(summarizeJobProgress({ phase: "discover", current: 0, total: 1 }).detail).toBe(
      "Finding chapters…",
    );
  });

  it("falls back to current/total for other job kinds", () => {
    expect(summarizeJobProgress({ phase: "extract", current: 3, total: 12 })).toEqual({
      percent: 25,
      detail: "Extract 3/12",
    });
  });
});
