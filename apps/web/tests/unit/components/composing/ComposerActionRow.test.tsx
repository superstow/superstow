import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerActionRow } from "@/components/composing/ComposerActionRow";
import type { Frontmatter } from "@/lib/api/types";

type Overrides = {
  buildPrompt?: () => string;
  buildReferenceOnly?: () => string;
  composerName?: string;
  frontmatter?: Frontmatter;
  canCopy?: boolean;
  now?: () => Date;
};

function renderRow(o: Overrides = {}) {
  render(() => (
    <ComposerActionRow
      buildPrompt={o.buildPrompt ?? (() => "ASSEMBLED PROMPT")}
      buildReferenceOnly={o.buildReferenceOnly ?? (() => "@ref breadcrumb")}
      composerName={o.composerName ?? "code-review"}
      frontmatter={o.frontmatter ?? {}}
      canCopy={o.canCopy ?? true}
      now={o.now ?? (() => new Date("2026-05-21T09:07:00"))}
    />
  ));
}

describe("ComposerActionRow", () => {
  let writeTextMock: ReturnType<typeof vi.fn>;
  let originalClipboard: typeof navigator.clipboard;

  beforeEach(() => {
    writeTextMock = vi.fn().mockResolvedValue(undefined);
    originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    });
    vi.restoreAllMocks();
  });

  it("disables all actions when canCopy is false", () => {
    renderRow({ canCopy: false });
    for (const id of [
      "composer-preview-button",
      "composer-copy-button",
      "composer-copy-refs-only-button",
      "composer-export-button",
    ]) {
      expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("Copy writes the assembled prompt and toasts the token estimate", async () => {
    renderRow({ buildPrompt: () => "x".repeat(40) }); // 40 chars → ~10 tokens
    fireEvent.click(screen.getByTestId("composer-copy-button"));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("x".repeat(40)));
    await waitFor(() => expect(screen.getByText(/Copied · ~10 tokens/)).toBeInTheDocument());
  });

  it("Copy without content writes the reference-only form", async () => {
    renderRow({ buildReferenceOnly: () => "see @design-doc" });
    fireEvent.click(screen.getByTestId("composer-copy-refs-only-button"));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("see @design-doc"));
    await waitFor(() => expect(screen.getByText(/Copied \(references only\)/)).toBeInTheDocument());
  });

  it("surfaces a danger toast when the clipboard write rejects", async () => {
    writeTextMock.mockRejectedValueOnce(new Error("denied"));
    renderRow();
    fireEvent.click(screen.getByTestId("composer-copy-button"));
    await waitFor(() => expect(screen.getByText(/Clipboard access denied/)).toBeInTheDocument());
  });

  it("Preview opens a modal showing the assembled prompt; its Copy writes it", async () => {
    renderRow({ buildPrompt: () => "PREVIEW BODY" });
    fireEvent.click(screen.getByTestId("composer-preview-button"));
    const text = await waitFor(() => screen.getByTestId("composer-preview-text"));
    expect(text.textContent).toContain("PREVIEW BODY");
    fireEvent.click(screen.getByTestId("composer-preview-copy"));
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("PREVIEW BODY"));
  });

  it("registers copy/preview handlers so the editor keymap fires the same paths", async () => {
    let commands:
      | { copy: () => void; copyWithoutContent: () => void; preview: () => void }
      | undefined;
    render(() => (
      <ComposerActionRow
        buildPrompt={() => "KEYMAP COPY"}
        buildReferenceOnly={() => "@ref"}
        composerName="x"
        frontmatter={{}}
        canCopy={true}
        registerCommands={(c) => {
          commands = c;
        }}
      />
    ));
    expect(commands).toBeDefined();
    commands?.copy();
    await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("KEYMAP COPY"));
    commands?.preview();
    await waitFor(() => expect(screen.getByTestId("composer-preview-text")).toBeInTheDocument());
  });

  it("Export triggers a download and toasts the filename", () => {
    // jsdom doesn't implement the Blob-URL APIs, so define mocks rather
    // than spy on (non-existent) methods.
    const createUrl = vi.fn(() => "blob:stub");
    const revokeUrl = vi.fn();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = createUrl;
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeUrl;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    renderRow({ composerName: "code-review", now: () => new Date("2026-05-21T09:07:00") });
    fireEvent.click(screen.getByTestId("composer-export-button"));
    expect(createUrl).toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
    expect(screen.getByText(/Exported code-review-2026-05-21-0907\.md/)).toBeInTheDocument();
  });
});
