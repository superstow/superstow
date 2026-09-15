/**
 * Driving the app's dropdown from a test.
 *
 * The dropdown is not a native `<select>` any more: a native one opens a list
 * the platform draws outside the document, which on WebKitGTK is a GTK menu no
 * CSS in the app can reach. Rebuilding it as a real listbox is the only way to
 * theme it, and the cost is that `fireEvent.change(select, ...)` no longer
 * means anything -- there is no select to change. Tests drive it the way a
 * person does: open it, then choose.
 */

import { fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { expect } from "vitest";

/** The trigger for a dropdown, by its `data-testid`. */
export function selectTrigger(testId: string): HTMLElement {
  return screen.getByTestId(testId);
}

/** What the trigger currently shows. Replaces reading `select.value`. */
export function selectedLabel(testId: string): string {
  return selectTrigger(testId).textContent?.trim() ?? "";
}

/** Open a dropdown and return its listbox. */
export async function openSelect(testId: string): Promise<HTMLElement> {
  fireEvent.click(selectTrigger(testId));
  return await waitFor(() => screen.getByTestId(`${testId}-list`));
}

/** Open a dropdown and choose the option with this label. */
export async function chooseOption(testId: string, label: string | RegExp): Promise<void> {
  const list = await openSelect(testId);
  fireEvent.click(within(list).getByRole("option", { name: label }));
  await waitFor(() => expect(screen.queryByTestId(`${testId}-list`)).toBeNull());
}

/** Open a dropdown, run assertions against its list, then close it. */
export async function withOpenSelect(
  testId: string,
  assert: (list: HTMLElement) => void,
): Promise<void> {
  const list = await openSelect(testId);
  assert(list);
  fireEvent.keyDown(list, { key: "Escape" });
}
