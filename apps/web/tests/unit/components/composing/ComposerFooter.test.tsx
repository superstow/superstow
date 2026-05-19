import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ComposerFooter } from "@/components/composing/ComposerFooter";
import { composerSchema } from "@/lib/editor/composer-schema";
import { emptyComposerDoc, jsonToDoc } from "@/lib/editor/composer-serialise";

describe("ComposerFooter", () => {
  it("shows zero counts for an empty doc and pluralises correctly", () => {
    render(() => <ComposerFooter doc={emptyComposerDoc()} saveState="idle" />);
    expect(screen.getByTestId("composer-footer-words")).toHaveTextContent("0 words");
    expect(screen.getByTestId("composer-footer-chars")).toHaveTextContent("0 chars");
    expect(screen.getByTestId("composer-footer-refs")).toHaveTextContent("0 refs");
  });

  it("renders the save state via the SaveStatus child", () => {
    render(() => <ComposerFooter doc={emptyComposerDoc()} saveState="saving" />);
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
    render(() => <ComposerFooter doc={doc} saveState="idle" />);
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
    render(() => <ComposerFooter doc={doc} saveState="idle" />);
    expect(screen.getByTestId("composer-footer-words")).toHaveTextContent("2 words");
    expect(screen.getByTestId("composer-footer-chars")).toHaveTextContent("11 chars");
  });
});
