import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerFooter } from "@/components/composing/ComposerFooter";
import { composerSchema } from "@/lib/editor/composer-schema";
import { emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";

const noopCopy = () => "";

describe("ComposerFooter", () => {
  it("shows zero counts for an empty doc and pluralises correctly", () => {
    render(() => <ComposerFooter doc={emptyComposerDoc()} saveState="idle" onCopy={noopCopy} />);
    expect(screen.getByTestId("composer-footer-words")).toHaveTextContent("0 words");
    expect(screen.getByTestId("composer-footer-chars")).toHaveTextContent("0 chars");
    expect(screen.getByTestId("composer-footer-refs")).toHaveTextContent("0 refs");
  });

  it("renders the save state via the SaveStatus child", () => {
    render(() => <ComposerFooter doc={emptyComposerDoc()} saveState="saving" onCopy={noopCopy} />);
    expect(screen.getByText("Saving…")).toBeInTheDocument();
  });

  it("uses singular forms when counts are 1", () => {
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
    render(() => <ComposerFooter doc={doc} saveState="idle" onCopy={noopCopy} />);
    expect(screen.getByTestId("composer-footer-words")).toHaveTextContent("1 word");
    expect(screen.getByTestId("composer-footer-chars")).toHaveTextContent("1 char");
    expect(screen.getByTestId("composer-footer-refs")).toHaveTextContent("1 ref");
  });

  it("reflects the doc contents", () => {
    const doc = jsonToDoc(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "hello world" }] }],
      }),
    );
    render(() => <ComposerFooter doc={doc} saveState="idle" onCopy={noopCopy} />);
    expect(screen.getByTestId("composer-footer-words")).toHaveTextContent("2 words");
    expect(screen.getByTestId("composer-footer-chars")).toHaveTextContent("11 chars");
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
      render(() => <ComposerFooter doc={emptyComposerDoc()} saveState="idle" onCopy={() => ""} />);
      const button = screen.getByTestId("composer-copy-button") as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it("writes the onCopy result to the clipboard and shows 'copied ✓' briefly", async () => {
      const doc = jsonToDoc(
        JSON.stringify({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
        }),
      );
      render(() => <ComposerFooter doc={doc} saveState="idle" onCopy={() => "the prompt text"} />);
      fireEvent.click(screen.getByTestId("composer-copy-button"));
      await waitFor(() => expect(writeTextMock).toHaveBeenCalledWith("the prompt text"));
      await waitFor(() =>
        expect(screen.getByTestId("composer-copy-button").textContent).toContain("copied ✓"),
      );
    });

    it("shows 'copy failed' if writeText rejects", async () => {
      writeTextMock.mockRejectedValueOnce(new Error("not allowed"));
      const doc = jsonToDoc(
        JSON.stringify({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "hello" }] }],
        }),
      );
      render(() => <ComposerFooter doc={doc} saveState="idle" onCopy={() => "prompt"} />);
      fireEvent.click(screen.getByTestId("composer-copy-button"));
      await waitFor(() =>
        expect(screen.getByTestId("composer-copy-button").textContent).toContain("copy failed"),
      );
    });

    it("does not call writeText when onCopy returns empty string", async () => {
      const doc = jsonToDoc(
        JSON.stringify({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
        }),
      );
      render(() => <ComposerFooter doc={doc} saveState="idle" onCopy={() => ""} />);
      fireEvent.click(screen.getByTestId("composer-copy-button"));
      expect(writeTextMock).not.toHaveBeenCalled();
    });
  });
});
