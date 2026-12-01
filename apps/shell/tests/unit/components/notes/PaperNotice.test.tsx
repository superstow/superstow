/**
 * The card a note's page shows in place of the note: a heading, a line on
 * what to do, and at most one button.
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { PaperNotice } from "@/components/notes/PaperNotice";

describe("PaperNotice", () => {
  it("heads with its title and follows with what to do", () => {
    render(() => (
      <PaperNotice tone="warning" title="This note is in the trash.">
        Restore it from Trash.
      </PaperNotice>
    ));
    const heading = screen.getByRole("heading", { level: 2, name: "This note is in the trash." });
    const card = heading.parentElement;
    expect(card).toHaveAttribute("data-tone", "warning");
    expect(heading.nextElementSibling?.textContent).toBe("Restore it from Trash.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("puts its button last, at its own width", () => {
    render(() => (
      <PaperNotice
        tone="danger"
        title="Couldn't load this note."
        action={<button type="button">Try again</button>}
      >
        Check your connection.
      </PaperNotice>
    ));
    const button = screen.getByRole("button", { name: "Try again" });
    const card = screen.getByRole("heading", { level: 2 }).parentElement;
    expect(card?.lastElementChild).toBe(button.parentElement);
    expect(button.parentElement).toHaveClass("self-start");
  });
});
