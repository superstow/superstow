import { fireEvent, render, screen } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { createSignal, type JSX } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { MoveToDialog } from "@/components/chrome/MoveToDialog";
import { ConfirmDialog } from "@/components/primitives/ConfirmDialog";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { ConflictDialog } from "@/components/reviewing/ConflictDialog";
import { ShortcutsPanel } from "@/components/reviewing/ShortcutsPanel";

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

const focused = () => document.activeElement as HTMLElement;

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

  it("closes on ESC by default, giving focus back to what opened it", async () => {
    const user = userEvent.setup();
    harness(false);
    await user.click(screen.getByTestId("trigger"));
    expect(screen.getByRole("button", { name: "close" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("trigger")).toHaveFocus();
  });

  // The press alone must leave it up: a tap's click comes after, and would land
  // on what the backdrop covered.
  it("closes on a click on the backdrop, not on the press, giving focus back", async () => {
    const user = userEvent.setup();
    harness(false);
    await user.click(screen.getByTestId("trigger"));
    const backdrop = screen.getByTestId("modal-backdrop");
    fireEvent.pointerDown(backdrop);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(backdrop);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("trigger")).toHaveFocus();
  });

  it("ignores ESC and backdrop when dismissible=false", () => {
    harness(true, false);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerDown(screen.getByTestId("modal-backdrop"));
    fireEvent.click(screen.getByTestId("modal-backdrop"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // The browser gives the click of a drag to what holds both of its ends.
  it("does not close on a drag from inside the dialog out to the backdrop", () => {
    harness();
    fireEvent.pointerDown(screen.getByText("Body text"));
    fireEvent.click(screen.getByTestId("modal-backdrop"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  const nothing = () => {};
  it.each<[string, () => JSX.Element, role: string, name: string]>([
    [
      "the field that asked for it",
      () => (
        <MoveToDialog
          label="a note"
          folders={["inbox"]}
          currentFolder={null}
          onMove={nothing}
          onCreateAndMove={nothing}
          onClose={nothing}
        />
      ),
      "textbox",
      "Destination folder",
    ],
    [
      "Cancel in a destructive question, whatever comes before it",
      () => (
        <ConfirmDialog
          title="Delete it?"
          confirmLabel="Move to Trash"
          tone="danger"
          onConfirm={nothing}
          onCancel={nothing}
        >
          <a href="#note">A note that links here</a>
        </ConfirmDialog>
      ),
      "button",
      "Cancel",
    ],
    [
      "Cancel when one of the choices discards something",
      () => <ConflictDialog open onEditFirst={nothing} onDiscard={nothing} onCancel={nothing} />,
      "button",
      "Cancel",
    ],
    [
      "the choice already made in a set of radio buttons",
      () => (
        <Modal open onClose={nothing}>
          <input type="radio" name="length" aria-label="One month" />
          <input type="radio" name="length" aria-label="One year" checked />
        </Modal>
      ),
      "radio",
      "One year",
    ],
    [
      "Close when it is the only control",
      () => <ShortcutsPanel open onClose={nothing} />,
      "button",
      "Close",
    ],
  ])("opens with focus on %s", async (_, dialog, role, name) => {
    render(dialog);
    await vi.waitFor(() => expect(screen.getByRole("dialog")).toContainElement(focused()));
    expect(focused()).toBe(screen.getByRole(role, { name }));
  });

  it("keeps Tab and Shift+Tab inside, reaching every control it can, Close included", async () => {
    const user = userEvent.setup();
    const [busy, setBusy] = createSignal(false);
    const [onTop, setOnTop] = createSignal(false);
    render(() => (
      <>
        <button type="button">Before</button>
        <Modal open onClose={nothing}>
          <input aria-label="Name" />
          <input type="radio" name="length" aria-label="One month" checked />
          <input type="radio" name="length" aria-label="One year" />
          <button type="button" tabIndex={-1}>
            Not a tab stop
          </button>
          <button type="button" disabled={busy()}>
            Save
          </button>
        </Modal>
        <Modal open={onTop()} onClose={nothing}>
          <button type="button">Yes</button>
          <button type="button">No</button>
        </Modal>
        <button type="button">After</button>
      </>
    ));
    const stops = async (shift: boolean, count: number) => {
      const names: string[] = [];
      for (let i = 0; i < count; i++) {
        await user.tab({ shift });
        names.push(focused().getAttribute("aria-label") ?? focused().textContent ?? "");
      }
      return names;
    };

    await vi.waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
    expect(await stops(false, 4)).toEqual(["One month", "Save", "Close", "Name"]);
    expect(await stops(true, 4)).toEqual(["Close", "Save", "One month", "Name"]);

    // The last control going disabled leaves the checked radio as the last stop,
    // and focus on nothing is brought back in.
    setBusy(true);
    expect(await stops(false, 2)).toEqual(["One month", "Close"]);
    for (const [shift, stop] of [
      [false, "Close"],
      [true, "One month"],
    ] as const) {
      focused().blur();
      expect(await stops(shift, 1)).toEqual([stop]);
    }

    // A dialog opened on top keeps Tab until it closes.
    setOnTop(true);
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Yes" })).toHaveFocus());
    expect(await stops(false, 3)).toEqual(["No", "Close", "Yes"]);
    expect(await stops(true, 3)).toEqual(["Close", "No", "Yes"]);
    setOnTop(false);
    expect(await stops(false, 1)).toEqual(["Close"]);

    // A real browser focuses the container when its plain text is clicked.
    setBusy(false);
    const dialog = screen.getByRole("dialog");
    dialog.focus();
    expect(await stops(true, 1)).toEqual(["Save"]);
    dialog.focus();
    expect(await stops(false, 1)).toEqual(["Close"]);
  });
});
