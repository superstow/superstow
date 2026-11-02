/**
 * The dropdown, which is ours now rather than the platform's.
 *
 * A native `<select>` opens a list the platform draws outside the document,
 * which no CSS in the app can reach, so a dark app could open a white list
 * with a blue highlight no matter what the page said.
 *
 * Rebuilding it is the only way to theme it, and the bill for rebuilding a
 * native control is the behaviour you stop inheriting. These pin that bill:
 * the keyboard contract, what the trigger reports, and the case where the
 * stored value is not in the list.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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

  it("stays inside the window when the options are long", async () => {
    // A ref field lists note paths, which are as long as the user's folders
    // are deep. With only a min-width the list grew to its longest entry and
    // ran off the right of the screen, taking the entries with it.
    const long = [
      { value: "1", label: "containerised-agentic-dev-environment-with-a-very-long-name" },
      { value: "2", label: "restic-backup-midday-schedule-warm-generation-and-more-words" },
    ];
    render(() => (
      <Select value="1" options={long} onChange={vi.fn()} aria-label="Long" data-testid="long" />
    ));
    fireEvent.click(screen.getByTestId("long"));
    const list = await waitFor(() => screen.getByTestId("long-list"));

    const left = Number.parseFloat(list.style.left);
    const maxWidth = Number.parseFloat(list.style.maxWidth);
    expect(left).toBeGreaterThanOrEqual(0);
    // The right edge is the window's, not wherever the longest label ends.
    expect(left + maxWidth).toBeLessThanOrEqual(window.innerWidth);
  });

  it("scrolls rather than truncating, because the tail of a path identifies it", async () => {
    render(() => (
      <Select
        value="a"
        options={FRUIT}
        onChange={vi.fn()}
        aria-label="Fruit"
        data-testid="scrolly"
      />
    ));
    fireEvent.click(screen.getByTestId("scrolly"));
    const list = await waitFor(() => screen.getByTestId("scrolly-list"));
    expect(list.className).toContain("overflow-auto");
    // Rows may exceed the box (so it can scroll) while still spanning its full
    // width (so the highlight does not stop at the label).
    const rows = list.firstElementChild as HTMLElement;
    expect(rows.className).toContain("w-max");
    expect(rows.className).toContain("min-w-full");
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

  it("removes every window and document listener it added when unmounted", () => {
    const windowAdd = vi.spyOn(window, "addEventListener");
    const windowRemove = vi.spyOn(window, "removeEventListener");
    const documentAdd = vi.spyOn(document, "addEventListener");
    const documentRemove = vi.spyOn(document, "removeEventListener");
    onTestFinished(() => {
      for (const spy of [windowAdd, windowRemove, documentAdd, documentRemove]) spy.mockRestore();
    });

    for (let i = 0; i < 4; i++) {
      const { unmount } = render(() => (
        <Select value="a" options={FRUIT} onChange={() => {}} aria-label="Fruit" />
      ));
      unmount();
    }

    const resizeAdds = windowAdd.mock.calls.filter((c) => c[0] === "resize");
    const resizeRemoves = windowRemove.mock.calls.filter((c) => c[0] === "resize");
    expect(resizeAdds).toHaveLength(4);
    expect(resizeRemoves.map((c) => c[1])).toEqual(resizeAdds.map((c) => c[1]));

    const pointerAdds = documentAdd.mock.calls.filter((c) => c[0] === "pointerdown");
    const pointerRemoves = documentRemove.mock.calls.filter((c) => c[0] === "pointerdown");
    expect(pointerAdds).toHaveLength(4);
    expect(pointerRemoves.map((c) => c[1])).toEqual(pointerAdds.map((c) => c[1]));
  });

  it("closes the open list when the window resizes", () => {
    renderSelect();
    fireEvent.click(screen.getByTestId("fruit"));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
