/**
 * A yes-or-no dialog: a title that names it, what will happen, Cancel and a
 * confirm button whose colour says whether the step destroys anything.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "@/components/primitives/ConfirmDialog";

function open(tone?: "danger" | "primary") {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(() => (
    <ConfirmDialog
      titleId="confirm-title"
      title="Delete it?"
      confirmLabel="Move to Trash"
      tone={tone}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>It can be restored.</p>
    </ConfirmDialog>
  ));
  return { onConfirm, onCancel };
}

describe("ConfirmDialog", () => {
  it("is a dialog named by its title, with the body under it", () => {
    open();
    const dialog = screen.getByRole("dialog", { name: "Delete it?" });
    expect(screen.getByRole("heading", { name: "Delete it?" })).toHaveAttribute(
      "id",
      "confirm-title",
    );
    expect(dialog).toHaveTextContent("It can be restored.");
  });

  it("confirms with the confirm button and cancels with Cancel", () => {
    const { onConfirm, onCancel } = open();
    fireEvent.click(screen.getByRole("button", { name: "Move to Trash" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("cancels on Escape", () => {
    const { onCancel } = open();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("draws the confirm button as primary unless the step is dangerous", () => {
    open();
    expect(screen.getByRole("button", { name: "Move to Trash" })).toHaveAttribute(
      "data-variant",
      "primary",
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute(
      "data-variant",
      "secondary",
    );
  });

  it("draws the confirm button as danger for a dangerous step", () => {
    open("danger");
    expect(screen.getByRole("button", { name: "Move to Trash" })).toHaveAttribute(
      "data-variant",
      "danger",
    );
  });
});
