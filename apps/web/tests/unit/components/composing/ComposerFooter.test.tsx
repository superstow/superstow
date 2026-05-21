import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { Node } from "prosemirror-model";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerFooter } from "@/components/composing/ComposerFooter";
import { composerSchema } from "@/lib/editor/composer-schema";
import { emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";
import type { WrapperFormat } from "@/lib/editor/wrapper-format";

const noopCopy = () => "";

// Footer has grown a fair few props; a small builder keeps each test
// focused on the one or two it actually exercises.
function renderFooter(
  overrides: {
    doc?: Node;
    saveState?: "idle" | "saving";
    tokens?: number;
    contextWindow?: number | null;
    tokenBudgetWarnAt?: number;
    wrapperFormat?: WrapperFormat;
    onWrapperFormatChange?: (f: WrapperFormat) => void;
    onCopy?: () => string;
  } = {},
): void {
  const props = {
    doc: overrides.doc ?? emptyComposerDoc(),
    saveState: overrides.saveState ?? ("idle" as const),
    tokens: overrides.tokens ?? 0,
    contextWindow: overrides.contextWindow === undefined ? null : overrides.contextWindow,
    tokenBudgetWarnAt: overrides.tokenBudgetWarnAt ?? 80,
    wrapperFormat: overrides.wrapperFormat ?? ("xml" as const),
    onWrapperFormatChange: overrides.onWrapperFormatChange ?? (() => {}),
    onCopy: overrides.onCopy ?? noopCopy,
  };
  render((): JSX.Element => <ComposerFooter {...props} />);
}

function docWithText(text: string): Node {
  return jsonToDoc(
    JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    }),
  );
}

describe("ComposerFooter", () => {
  it("shows zero refs for an empty doc", () => {
    renderFooter();
    expect(screen.getByTestId("composer-footer-refs")).toHaveTextContent("0 refs");
  });

  it("renders the save state via the SaveStatus child", () => {
    renderFooter({ saveState: "saving" });
    expect(screen.getByText("Saving…")).toBeInTheDocument();
  });

  it("uses the singular 'ref' form when there is exactly one", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.text("x"),
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "A",
        }),
      ]),
    ]);
    renderFooter({ doc });
    expect(screen.getByTestId("composer-footer-refs")).toHaveTextContent("1 ref");
  });

  describe("token counter", () => {
    it("shows `~N tokens` with no budget when contextWindow is null", () => {
      renderFooter({ doc: docWithText("hello"), tokens: 4218, contextWindow: null });
      const el = screen.getByTestId("composer-footer-tokens");
      // Compute via the same toLocaleString() the component uses so the
      // assertion isn't tied to the CI runner's locale (en-US comma vs
      // de-DE dot vs fr NBSP grouping).
      expect(el).toHaveTextContent(`~${(4218).toLocaleString()} tokens`);
      expect(el.getAttribute("data-budget-state")).toBe("neutral");
    });

    it("shows `~N / 200K tokens` when a context window is set", () => {
      renderFooter({ doc: docWithText("hello"), tokens: 4218, contextWindow: 200000 });
      expect(screen.getByTestId("composer-footer-tokens")).toHaveTextContent(
        `~${(4218).toLocaleString()} / 200K tokens`,
      );
    });

    it("is neutral below the warn threshold", () => {
      renderFooter({ tokens: 1000, contextWindow: 200000, tokenBudgetWarnAt: 80 });
      expect(screen.getByTestId("composer-footer-tokens").getAttribute("data-budget-state")).toBe(
        "neutral",
      );
    });

    it("goes warm between the warn threshold and the window", () => {
      // 170K of 200K = 85% > 80% warn-at.
      renderFooter({ tokens: 170000, contextWindow: 200000, tokenBudgetWarnAt: 80 });
      expect(screen.getByTestId("composer-footer-tokens").getAttribute("data-budget-state")).toBe(
        "warm",
      );
    });

    it("goes danger at or above the window", () => {
      renderFooter({ tokens: 210000, contextWindow: 200000, tokenBudgetWarnAt: 80 });
      expect(screen.getByTestId("composer-footer-tokens").getAttribute("data-budget-state")).toBe(
        "danger",
      );
    });

    it("names the budget status as visually-hidden text so it isn't colour-only", () => {
      renderFooter({ tokens: 210000, contextWindow: 200000, tokenBudgetWarnAt: 80 });
      expect(screen.getByTestId("composer-footer-tokens")).toHaveTextContent("over budget");
    });

    it("reads 'approaching limit' in the warm band", () => {
      renderFooter({ tokens: 170000, contextWindow: 200000, tokenBudgetWarnAt: 80 });
      expect(screen.getByTestId("composer-footer-tokens")).toHaveTextContent("approaching limit");
    });

    it("adds no status text in the neutral band", () => {
      renderFooter({ tokens: 1000, contextWindow: 200000, tokenBudgetWarnAt: 80 });
      const el = screen.getByTestId("composer-footer-tokens");
      expect(el).not.toHaveTextContent("budget");
      expect(el).not.toHaveTextContent("limit");
    });
  });

  describe("copy button", () => {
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
    });

    it("is disabled for an empty doc", () => {
      renderFooter({ onCopy: () => "" });
      const button = screen.getByTestId("composer-copy-button") as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it("writes the onCopy result to the clipboard and shows 'copied ✓' briefly", async () => {
      renderFooter({ doc: docWithText("hello"), onCopy: () => "the prompt text" });
      fireEvent.click(screen.getByTestId("composer-copy-button"));
      await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("the prompt text"));
      await waitFor(() =>
        expect(screen.getByTestId("composer-copy-button").textContent).toContain("copied ✓"),
      );
    });

    it("shows 'copy failed' if writeText rejects", async () => {
      writeTextMock.mockRejectedValueOnce(new Error("not allowed"));
      renderFooter({ doc: docWithText("hello"), onCopy: () => "prompt" });
      fireEvent.click(screen.getByTestId("composer-copy-button"));
      await waitFor(() =>
        expect(screen.getByTestId("composer-copy-button").textContent).toContain("copy failed"),
      );
    });

    it("does not call writeText when onCopy returns empty string", () => {
      renderFooter({ doc: docWithText("x"), onCopy: () => "" });
      fireEvent.click(screen.getByTestId("composer-copy-button"));
      expect(writeTextMock).not.toHaveBeenCalled();
    });
  });

  describe("wrapper-format select", () => {
    it("reflects the active wrapper format as the selected option", () => {
      renderFooter({ wrapperFormat: "markdown" });
      const select = screen.getByTestId("composer-wrapper-format") as HTMLSelectElement;
      expect(select.value).toBe("markdown");
    });

    it("calls onWrapperFormatChange with the chosen format", () => {
      const onChange = vi.fn();
      renderFooter({ onWrapperFormatChange: onChange });
      const select = screen.getByTestId("composer-wrapper-format") as HTMLSelectElement;
      fireEvent.change(select, { target: { value: "json" } });
      expect(onChange).toHaveBeenCalledWith("json");
    });

    it("offers all four wrapper formats", () => {
      renderFooter();
      const options = Array.from(
        (screen.getByTestId("composer-wrapper-format") as HTMLSelectElement).options,
      ).map((o) => o.value);
      expect(options.sort()).toEqual(["json", "markdown", "plain", "xml"]);
    });
  });
});
