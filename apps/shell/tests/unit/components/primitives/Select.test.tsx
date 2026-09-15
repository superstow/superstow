/**
 * The dropdown, which is ours now rather than the platform's.
 *
 * A native `<select>` opens a list the platform draws outside the document —
 * on WebKitGTK a GTK menu following the desktop theme, which is why a dark app
 * opened a white list with a blue highlight no matter what the page said, and
 * why `color-scheme` did not help either.
 *
 * Rebuilding it is the only way to theme it, and the bill for rebuilding a
 * native control is the behaviour you stop inheriting. These pin that bill:
 * the keyboard contract, what the trigger reports, and the case where the
 * stored value is not in the list.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { Select } from "@/components/primitives/Select";

const FRUIT = [
  { value: "a", label: "Apple" },
  { value: "b", label: "Banana" },
  { value: "c", label: "Cherry" },
];

function renderSelect(value = "a", onChange = vi.fn()) {
  const [v, setV] = createSignal(value);
  render(() => (
    <Select
      value={v()}
      options={FRUIT}
      onChange={(next) => {
        setV(next);
        onChange(next);
      }}
      aria-label="Fruit"
      data-testid="fruit"
    />
  ));
  return onChange;
}

describe("Select", () => {
  it("shows the label for the current value, not the raw value", () => {
    renderSelect("b");
    expect(screen.getByTestId("fruit")).toHaveTextContent("Banana");
  });

  it("opens on click and reports its options", async () => {
    renderSelect();
    fireEvent.click(screen.getByTestId("fruit"));
    const list = await waitFor(() => screen.getByTestId("fruit-list"));
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent?.trim()),
    ).toEqual(["Apple", "Banana", "Cherry"]);
    expect(screen.getByTestId("fruit")).toHaveAttribute("aria-expanded", "true");
  });

  it("marks the current value as selected, so the list says where you are", async () => {
    renderSelect("c");
    fireEvent.click(screen.getByTestId("fruit"));
    const list = await waitFor(() => screen.getByTestId("fruit-list"));
    expect(within(list).getByRole("option", { name: "Cherry" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(within(list).getByRole("option", { name: "Apple" })).toHaveAttribute(
      "aria-selected",
      "false",
    );
  });

  it("chooses on click and closes", async () => {
    const onChange = renderSelect();
    fireEvent.click(screen.getByTestId("fruit"));
    const list = await waitFor(() => screen.getByTestId("fruit-list"));
    fireEvent.click(within(list).getByRole("option", { name: "Cherry" }));
    await waitFor(() => expect(screen.queryByTestId("fruit-list")).toBeNull());
    expect(onChange).toHaveBeenCalledWith("c");
    expect(screen.getByTestId("fruit")).toHaveTextContent("Cherry");
  });

  it("opens from the keyboard and lands on the current value", async () => {
    renderSelect("b");
    fireEvent.keyDown(screen.getByTestId("fruit"), { key: "ArrowDown" });
    const list = await waitFor(() => screen.getByTestId("fruit-list"));
    // Focus starts on what is selected, not at the top: arrowing should move
    // from where you are.
    await waitFor(() =>
      expect(document.activeElement).toBe(within(list).getByRole("option", { name: "Banana" })),
    );
  });

  it("moves focus with the arrows and does not run off the ends", async () => {
    renderSelect("a");
    fireEvent.keyDown(screen.getByTestId("fruit"), { key: "Enter" });
    const list = await waitFor(() => screen.getByTestId("fruit-list"));
    await waitFor(() => expect(document.activeElement).toHaveTextContent("Apple"));

    fireEvent.keyDown(list, { key: "ArrowUp" });
    // Already at the top: staying put beats wrapping to the bottom, which
    // reads as the list jumping.
    expect(document.activeElement).toHaveTextContent("Apple");

    fireEvent.keyDown(list, { key: "End" });
    expect(document.activeElement).toHaveTextContent("Cherry");
    fireEvent.keyDown(list, { key: "ArrowDown" });
    expect(document.activeElement).toHaveTextContent("Cherry");
    fireEvent.keyDown(list, { key: "Home" });
    expect(document.activeElement).toHaveTextContent("Apple");
  });

  it("closes on Escape and gives focus back to the trigger", async () => {
    renderSelect();
    fireEvent.click(screen.getByTestId("fruit"));
    const list = await waitFor(() => screen.getByTestId("fruit-list"));
    fireEvent.keyDown(list, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("fruit-list")).toBeNull());
    // Losing focus to the body on close strands a keyboard user.
    expect(document.activeElement).toBe(screen.getByTestId("fruit"));
  });

  it("shows a stored value that is not in the list rather than the first option", () => {
    render(() => (
      <Select
        value="p-deleted"
        options={FRUIT}
        onChange={vi.fn()}
        aria-label="Fruit"
        data-testid="orphan"
      />
    ));
    // Rendering the first option would misreport what is stored, which is how
    // a native select silently clobbers a deleted reference.
    expect(screen.getByTestId("orphan")).toHaveTextContent("p-deleted");
  });

  it("cannot be opened while disabled", () => {
    render(() => (
      <Select
        value="a"
        options={FRUIT}
        onChange={vi.fn()}
        disabled
        aria-label="Fruit"
        data-testid="off"
      />
    ));
    fireEvent.click(screen.getByTestId("off"));
    expect(screen.queryByTestId("off-list")).toBeNull();
  });
});
