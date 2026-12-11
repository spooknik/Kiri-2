// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { createElement } from "react";
import { ToastProvider } from "@/components/ui";
import { ApiClientError } from "@/lib/api-client";
import type { ResolveUrlResponse } from "@/lib/contracts/plugins";
import { ConfigureSourceDialog } from "./configure-source-dialog";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const resolveMutate = vi.fn();
const configureMutate = vi.fn();

vi.mock("@/hooks/use-plugins", () => ({
  useResolveUrl: () => ({ mutate: resolveMutate, isPending: false }),
}));

vi.mock("@/hooks/use-source", () => ({
  useConfigureSource: () => ({ mutate: configureMutate, isPending: false }),
}));

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  });
});

afterEach(() => {
  cleanup();
  resolveMutate.mockReset();
  configureMutate.mockReset();
});

const NEEDS_CAPTURE_RESPONSE: ResolveUrlResponse = {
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

function renderDialog() {
  return render(
    createElement(
      ToastProvider,
      null,
      createElement(ConfigureSourceDialog, {
        open: true,
        onClose: vi.fn(),
        seriesId: "series-1",
      }),
    ),
  );
}

describe("ConfigureSourceDialog (capture mode)", () => {
  it("explains browser capture with site link and Check again when resolve returns needsCapture", () => {
    resolveMutate.mockImplementation(
      (_input: unknown, opts?: { onSuccess?: (data: ResolveUrlResponse) => void }) => {
        opts?.onSuccess?.(NEEDS_CAPTURE_RESPONSE);
      },
    );

    renderDialog();
    const input = screen.getByLabelText("Series URL");
    fireEvent.change(input, {
      target: { value: "https://www.mangago.me/read-manga/mousetrap/" },
    });
    fireEvent.blur(input);

    expect(screen.getByText(/Mangago reads this site through your browser/i)).toBeInTheDocument();
    expect(screen.queryByText(/no installed plugin handles/i)).not.toBeInTheDocument();
    const openLink = screen.getByRole("link", { name: /open on mangago/i });
    expect(openLink).toHaveAttribute("href", "https://www.mangago.me/read-manga/mousetrap/");
    expect(openLink).toHaveAttribute("target", "_blank");

    fireEvent.click(screen.getByRole("button", { name: /check again/i }));
    expect(resolveMutate).toHaveBeenCalledTimes(2);
  });

  it("turns a 422 NEEDS_CAPTURE submit error into the browser capture call to action", () => {
    configureMutate.mockImplementation(
      (_input: unknown, opts?: { onError?: (err: ApiClientError) => void }) => {
        opts?.onError?.(
          new ApiClientError(422, "NEEDS_CAPTURE", "Open the page in your browser", {
            pluginId: "mangago",
            pluginName: "Mangago",
            captureUrl: "https://www.mangago.me/read-manga/mousetrap/",
            captureKind: "series",
          }),
        );
      },
    );

    renderDialog();
    const input = screen.getByLabelText("Series URL");
    fireEvent.change(input, {
      target: { value: "https://www.mangago.me/read-manga/mousetrap/" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(screen.getByText(/Mangago reads this site through your browser/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open on mangago/i })).toHaveAttribute(
      "href",
      "https://www.mangago.me/read-manga/mousetrap/",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
