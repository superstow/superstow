import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it } from "vitest";
import { SuggestionView } from "@/components/reviewing/SuggestionView";
import { diffLines } from "@/lib/diff/lines";
import { _resetShortcutRegistryForTests } from "@/lib/keyboard/registry";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

/** Forty lines with a word changed on the fifth and two lines added at the end. */
function edited() {
  const before = lines(40);
  const after = [...before, "<b>bold</b>", "- last"];
  after[4] = "line five";
  return diffLines(before.join("\n"), after.join("\n"));
}

const show = (diff = edited()) =>
  render(() => <SuggestionView diff={diff} path="specs/ref" meta="from laptop" />);

/** A hunk's rows as "old new text", with what a screen reader hears first. */
const rowsOf = (hunk: HTMLElement) =>
  [...hunk.querySelectorAll<HTMLElement>("[data-diff]")].map((row) =>
    [...row.children].map((cell) => cell.textContent).join("|"),
  );

/** A huge diff's parts, found by attribute: role queries over thousands of
 *  rows take seconds here. */
const hunk = (n: number, of: number) =>
  document.querySelector<HTMLElement>(`[role="group"][aria-label="Change ${n} of ${of}"]`);
const builtRows = () => document.querySelectorAll("[data-diff]").length;
const button = (name: RegExp) =>
  [...document.querySelectorAll("button")].find((b) =>
    name.test(b.getAttribute("aria-label") ?? ""),
  );
/** Presses the button until it is gone; how often that took. */
function pressAll(name: RegExp): number {
  let times = 0;
  for (let b = button(name); b && times < 50; b = button(name), times++) fireEvent.click(b);
  return times;
}

beforeEach(() => {
  _resetShortcutRegistryForTests();
});

describe("SuggestionView", () => {
  it("shows each change with its line numbers, signs, context and changed words", () => {
    const { container } = show();
    expect(rowsOf(screen.getByRole("group", { name: "Change 1 of 2" }))).toEqual([
      "2|2||line 2",
      "3|3||line 3",
      "4|4||line 4",
      "5||-|Removed: line 5",
      "|5|+|Added: line five",
      "6|6||line 6",
      "7|7||line 7",
      "8|8||line 8",
    ]);
    // Only the words that differ are marked, on the line they belong to.
    expect(container.querySelector("del")).toHaveTextContent(/^5$/);
    expect([...container.querySelectorAll("ins")].map((el) => el.textContent)).toEqual(["five"]);
    // An agent's text stays text.
    expect(rowsOf(screen.getByRole("group", { name: "Change 2 of 2" })).slice(-2)).toEqual([
      "|41|+|Added: <b>bold</b>",
      "|42|+|Added: - last",
    ]);

    expect(screen.getByText("specs/ref")).toBeInTheDocument();
    expect(screen.getByText("from laptop")).toBeInTheDocument();
    expect(screen.getByText("2 changes")).toBeInTheDocument();
    expect(screen.getByTestId("diff-counts")).toHaveTextContent(
      "+3 -13 lines added, 1 line removed",
    );
  });

  it("unfolds the unchanged lines between changes in place, and moves the focus to them", () => {
    show();
    expect(screen.queryByText("line 20")).toBeNull();
    expect(screen.getByRole("button", { name: /show 1 unchanged line$/i })).toBeInTheDocument();
    const fold = screen.getByRole("button", { name: /show 29 unchanged lines/i });
    fireEvent.click(fold);
    expect(fold).not.toBeInTheDocument();
    const unfolded = screen.getByRole("group", { name: /unchanged lines/i });
    expect(rowsOf(unfolded)).toHaveLength(29);
    expect(within(unfolded).getByText("line 20")).toBeInTheDocument();
    expect(unfolded).toHaveFocus();
  });

  it("steps through the changes with the buttons and the keys, which the panel lists", () => {
    show();
    const status = screen.getByRole("status");
    const next = screen.getByRole("button", { name: "Next change" });
    next.focus();
    fireEvent.click(next);
    expect(status).toHaveTextContent("Change 1 of 2");
    expect(next).toHaveFocus();
    fireEvent.keyDown(next, { key: "]" });
    expect(status).toHaveTextContent("Change 2 of 2");
    const second = screen.getByRole("group", { name: "Change 2 of 2" });
    expect(second).toHaveFocus();
    // Past the last, it stays there.
    fireEvent.keyDown(second, { key: "]" });
    expect(status).toHaveTextContent("Change 2 of 2");
    fireEvent.keyDown(second, { key: "[" });
    expect(status).toHaveTextContent("Change 1 of 2");
    fireEvent.click(screen.getByRole("button", { name: "Previous change" }));
    expect(status).toHaveTextContent("Change 1 of 2");

    fireEvent.keyDown(document.body, { key: "?" });
    const navigation = within(screen.getByRole("dialog"))
      .getAllByTestId("shortcuts-section")
      .find((section) => within(section).queryByRole("heading", { name: "Navigation" }));
    expect(navigation).toHaveTextContent(/Next change\].*Previous change\[/);
  });

  it.each([
    ["the same", "the same", /no changes to the body/i],
    ["the\r\nsame", "the\nsame", /only line endings changed/i],
  ])("says when no line changed, with nothing to step through: %j", (before, after, says) => {
    show(diffLines(before, after));
    expect(screen.getByText(says)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /change/i })).toBeNull();
  });

  it("builds a huge diff in parts, says what is not shown yet, and steps into it", () => {
    // Every tenth of 20,000 lines changed: hunks of their own, 2,000 of them.
    const before = lines(20_000);
    const after = before.map((l, i) => (i % 10 === 5 ? `${l} x` : l));
    show(diffLines(before.join("\n"), after.join("\n")));
    const first = builtRows();
    expect(first).toBeLessThan(2000);
    expect(screen.getByTestId("diff-counts")).toHaveTextContent("+2000 -2000");
    const note = document.querySelector('[role="note"]');
    expect(note).toHaveTextContent(/lines not shown yet, [\d,]+ of them changed/);
    expect(note).toHaveTextContent(/approximate/i);

    const last = document.querySelectorAll('[role="group"][aria-label^="Change "]').length;
    // Scrolled to the end of what is built, the next change is one that is not.
    const scroller = hunk(1, 2000)?.closest<HTMLElement>('[data-component="document-scroll"]');
    if (scroller) scroller.scrollTop = 5000;
    fireEvent.keyDown(document.body, { key: "]" });
    expect(hunk(last + 1, 2000)).toHaveFocus();
    expect(builtRows()).toBeLessThan(first + 2000);
  });

  it("builds one huge change, and one huge gap, in parts down to the last line", () => {
    const { unmount } = show(diffLines("", "\n".repeat(2499)));
    const left = (2500 - builtRows()).toLocaleString("en");
    expect(button(/not shown yet/)).toHaveTextContent(
      `${left} lines not shown yet, all of them changed`,
    );
    expect(pressAll(/not shown yet/)).toBeGreaterThan(1);
    expect(builtRows()).toBe(2500);
    // All of it is shown, and adding to an empty note is exact.
    expect(document.querySelector('[role="note"]')).toBeNull();
    unmount();

    const gap = lines(2500);
    show(diffLines(gap.join("\n"), ["new", ...gap].join("\n")));
    expect(button(/show 2,497 unchanged lines/i)).toBeDefined();
    expect(pressAll(/unchanged lines/)).toBeGreaterThan(1);
    expect(builtRows()).toBe(2501);
  });
});
