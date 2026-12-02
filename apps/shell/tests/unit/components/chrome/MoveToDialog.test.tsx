/** The move picker's keyboard: a move cannot be undone, so only a meant Enter moves. */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { expect, it, vi } from "vitest";
import { MoveToDialog } from "@/components/chrome/MoveToDialog";

it.each([
  ["the key that opened it, still held down", { repeat: true }],
  ["the key that ends a composition", { isComposing: true }],
])("does not move on %s, and moves to the root on an Enter of its own", (_, stray) => {
  const onMove = vi.fn();
  const onCreateAndMove = vi.fn();
  render(() => (
    <MoveToDialog
      label="a note"
      folders={["inbox"]}
      currentFolder="inbox"
      onMove={onMove}
      onCreateAndMove={onCreateAndMove}
      onClose={() => {}}
    />
  ));
  const field = screen.getByRole("textbox", { name: "Destination folder" });

  fireEvent.keyDown(field, { key: "Enter", ...stray });
  expect(onMove).not.toHaveBeenCalled();

  fireEvent.keyDown(field, { key: "Enter" });
  expect(onMove).toHaveBeenCalledWith(null);

  // Nor does it make the folder typed.
  fireEvent.input(field, { target: { value: "new" } });
  fireEvent.keyDown(field, { key: "Enter", shiftKey: true, ...stray });
  expect(onCreateAndMove).not.toHaveBeenCalled();
});
