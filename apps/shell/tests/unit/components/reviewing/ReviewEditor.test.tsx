/**
 * The review editor writes the proposal body back as it was written, except
 * the block the reviewer typed into, as a note's own editor does on save.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { ReviewEditor } from "@/components/reviewing/ReviewEditor";

describe("ReviewEditor", () => {
  it("changes only the paragraph typed into, keeping the rest of the body as written", async () => {
    const onChange = vi.fn<(markdown: string) => void>();
    const body =
      "Setext title\n============\n\n_em_ and __strong__\n\n1) one\n2) two\n\nType here.\n\nSee [x][ref].\n\n[ref]: https://example.com\n";
    render(() => <ReviewEditor initialBody={body} onChange={onChange} />);

    const surface = screen.getByTestId("review-editor-surface");
    const para = [...surface.querySelectorAll("p")].find((p) => p.textContent === "Type here.");
    const text = para?.firstChild;
    if (!(text instanceof Text)) throw new Error("paragraph text not found");
    // A keystroke: the browser changes the DOM, and the view reads it back.
    text.data = "Type here now.";
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.lastCall?.[0]).toBe(body.replace("Type here.", "Type here now."));

    // The next change splices against the text just written.
    text.data = "Type here now, again.";
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    expect(onChange.mock.lastCall?.[0]).toBe(body.replace("Type here.", "Type here now, again."));
  });
});
