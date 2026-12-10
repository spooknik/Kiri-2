// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PixelFrog } from "./pixel-frog";

afterEach(() => {
  cleanup();
});

describe("PixelFrog", () => {
  it("renders a crisp 16x16 normal pixel frog with every rect inside bounds", () => {
    render(<PixelFrog />);
    const svg = screen.getByTestId("pixel-frog");
    expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(svg.getAttribute("data-mode")).toBe("normal");
    expect(svg.getAttribute("shape-rendering")).toBe("crispEdges");

    const rects = svg.querySelectorAll("rect");
    expect(rects.length).toBeGreaterThan(10);
    for (const rect of rects) {
      const x = Number(rect.getAttribute("x"));
      const y = Number(rect.getAttribute("y"));
      const width = Number(rect.getAttribute("width"));
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(x + width).toBeLessThanOrEqual(16);
      expect(y + 1).toBeLessThanOrEqual(16);
    }
  });

  it("switches to the fiery spicy palette in spicy mode with the same 16x16 footprint", () => {
    render(<PixelFrog spicy />);
    const svg = screen.getByTestId("pixel-frog");
    expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(svg.getAttribute("data-mode")).toBe("spicy");

    const fills = new Set(
      Array.from(svg.querySelectorAll("rect")).map((r) => r.getAttribute("fill")),
    );
    expect(fills.has("#ef4444")).toBe(true);
    expect(fills.has("#facc15")).toBe(true);
  });
});
