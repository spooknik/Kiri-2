// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { createElement, useState } from "react";
import type { ResolveUrlResponse } from "@/lib/contracts/plugins";
import { EMPTY_SERIES_FORM_VALUES } from "./series-form-utils";
import { SeriesForm } from "./series-form";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const resolveMutate = vi.fn();

vi.mock("@/hooks/use-plugins", () => ({
  useResolveUrl: () => ({ mutate: resolveMutate, isPending: false }),
}));

afterEach(() => {
  cleanup();
  resolveMutate.mockReset();
});

function ControlledForm() {
  const [values, setValues] = useState(EMPTY_SERIES_FORM_VALUES);
  return createElement(SeriesForm, {
    values,
    onValuesChange: setValues,
    submitLabel: "Add to library",
    onValidSubmit: vi.fn(),
  });
}

describe("SeriesForm (capture mode)", () => {
  it("shows the browser capture explanation and Check again when resolve returns needsCapture", () => {
    const response: ResolveUrlResponse = {
      handled: false,
      pluginId: "mangago",
      pluginName: "Mangago",
      normalizedUrl: null,
      slug: null,
      title: null,
      mediaType: null,
      coverUrl: null,
      needsCookie: false,
      needsCapture: true,
      captureUrl: "https://www.mangago.me/read-manga/mousetrap/",
      captureKind: "series",
      existingSeriesId: null,
    };
    resolveMutate.mockImplementation(
      (_input: unknown, opts?: { onSuccess?: (data: ResolveUrlResponse) => void }) => {
        opts?.onSuccess?.(response);
      },
    );

    render(createElement(ControlledForm));
    const urlInput = screen.getByLabelText("Source URL");
    fireEvent.change(urlInput, {
      target: { value: "https://www.mangago.me/read-manga/mousetrap/" },
    });
    fireEvent.blur(urlInput);

    expect(screen.getByText(/Mangago reads this site through your browser/i)).toBeInTheDocument();
    expect(screen.queryByText(/no installed plugin recognises this site/i)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open on mangago/i })).toHaveAttribute(
      "href",
      "https://www.mangago.me/read-manga/mousetrap/",
    );

    fireEvent.click(screen.getByRole("button", { name: /check again/i }));
    expect(resolveMutate).toHaveBeenCalledTimes(2);
  });
});
