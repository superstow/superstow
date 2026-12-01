/**
 * The card over a note's text that says its last changes are at risk: what
 * happened, an optional second line, and the buttons that answer it.
 */

import { render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import { EditorNotice } from "@/components/notes/EditorNotice";

describe("EditorNotice", () => {
  it("says what happened in its tone, found by its test id", () => {
    render(() => (
      <EditorNotice tone="danger" testId="editor-gone">
        This note was deleted.
      </EditorNotice>
    ));
    const card = screen.getByTestId("editor-gone");
    expect(card).toHaveAttribute("data-tone", "danger");
    expect(screen.getByText("This note was deleted.").tagName).toBe("P");
    expect(card.querySelector("[aria-hidden='true']")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("puts the answers in a row under the text", () => {
    render(() => (
      <EditorNotice
        tone="warning"
        testId="editor-stalled"
        actions={
          <>
            <button type="button">Put it back</button>
            <button type="button">Discard it</button>
          </>
        }
      >
        Not saved.
      </EditorNotice>
    ));
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Put it back", "Discard it"]);
    expect(buttons[0]?.parentElement).toBe(buttons[1]?.parentElement);
    expect(buttons[0]?.parentElement?.previousElementSibling?.textContent).toBe("Not saved.");
  });

  it("shows a second line only while there is one, and a warning mark when asked", () => {
    const [detail, setDetail] = createSignal<string | null>(null);
    render(() => (
      <EditorNotice tone="danger" testId="n" icon detail={detail()}>
        Changed somewhere else.
      </EditorNotice>
    ));
    const card = screen.getByTestId("n");
    expect(card.querySelectorAll("p")).toHaveLength(1);
    expect(card.querySelector(".i-iconoir-warning-triangle")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    setDetail("The sharing changed too.");
    expect(card.querySelectorAll("p")).toHaveLength(2);
    expect(screen.getByText("The sharing changed too.").tagName).toBe("P");
  });
});
