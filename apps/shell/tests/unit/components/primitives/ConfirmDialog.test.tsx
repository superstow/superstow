/**
 * A yes-or-no dialog: a title that names it, what will happen, Cancel and a
 * confirm button whose colour says whether the step destroys anything.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "@/components/primitives/ConfirmDialog";

function open(tone?: "danger" | "primary", busy = false) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const [busyState, setBusy] = createSignal(busy);
  render(() => (
    <ConfirmDialog
      titleId="confirm-title"
      title="Delete it?"
      confirmLabel="Move to Trash"
      busy={busyState()}
      busyLabel="Moving to Trash…"
      tone={tone}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      <p>It can be restored.</p>
    </ConfirmDialog>
  ));
  return { onConfirm, onCancel, setBusy };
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

  it("keeps a busy confirmation open against repeat clicks and dismissal", async () => {
    const { onConfirm, onCancel } = open("danger", true);
    const dialog = screen.getByRole("dialog", { name: "Delete it?" });
    const confirm = screen.getByRole("button", { name: "Moving to Trash…" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(confirm).toBeDisabled();
    expect(cancel).toBeDisabled();
    await vi.waitFor(() => expect(dialog).toHaveFocus());

    fireEvent.click(confirm);
    fireEvent.click(cancel);
    fireEvent.keyDown(document, { key: "Escape" });
    const backdrop = screen.getByTestId("modal-backdrop");
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  it("returns focus inside the dialog when busy ends", async () => {
    const user = userEvent.setup();
    const { setBusy } = open("danger", true);
    const dialog = screen.getByRole("dialog", { name: "Delete it?" });
    await vi.waitFor(() => expect(dialog).toHaveFocus());

    setBusy(false);

    const cancel = screen.getByRole("button", { name: "Cancel" });
    await vi.waitFor(() => expect(cancel).toHaveFocus());
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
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
