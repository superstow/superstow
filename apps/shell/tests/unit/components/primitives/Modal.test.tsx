import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";

function harness(initialOpen = true, dismissible?: boolean) {
  const [open, setOpen] = createSignal(initialOpen);
  const result = render(() => (
    <div>
      <button type="button" data-testid="trigger" onClick={() => setOpen(true)}>
        open
      </button>
      <Modal
        open={open()}
        onClose={() => setOpen(false)}
        labelledBy="modal-title"
        dismissible={dismissible}
      >
        <ModalHeader id="modal-title">Hello</ModalHeader>
        <ModalBody>Body text</ModalBody>
        <ModalFooter>
          <button type="button" onClick={() => setOpen(false)}>
            close
          </button>
        </ModalFooter>
      </Modal>
    </div>
  ));
  return { ...result, open, setOpen };
}

describe("Modal", () => {
  it("renders nothing when open=false", () => {
    harness(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders dialog with aria-modal and labelledby when open", () => {
    harness();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-labelledby", "modal-title");
    expect(dialog).toHaveAttribute("data-state", "open");
  });

  it("closes on ESC by default", () => {
    harness();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes on backdrop pointerdown by default", () => {
    harness();
    const backdrop = screen.getByTestId("modal-backdrop");
    fireEvent.pointerDown(backdrop);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("ignores ESC and backdrop when dismissible=false", () => {
    harness(true, false);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerDown(screen.getByTestId("modal-backdrop"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("does not close on pointerdown inside the dialog", () => {
    harness();
    const dialog = screen.getByRole("dialog");
    fireEvent.pointerDown(dialog);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
