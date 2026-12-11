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

/** A line that changes only at its end, and how it should read. */
const same = (text: string, shown = text) => [
  `${text} old`,
  `${text} new`,
  `${shown} old`,
  `${shown} new`,
];

const show = (diff = edited()) =>
  render(() => <SuggestionView diff={diff} path="specs/ref" meta="from laptop" />);

/** A cell's text, without a line's mixed-direction mark (tested on its own). */
function cellText(cell: Element): string {
  const copy = cell.cloneNode(true) as Element;
  for (const mark of copy.querySelectorAll("[data-bidi]")) mark.remove();
  return copy.textContent ?? "";
}

/** A hunk's rows as "old new text", with what a screen reader hears first. */
const rowsOf = (hunk: HTMLElement) =>
  [...hunk.querySelectorAll<HTMLElement>("[data-diff]")].map((row) =>
    [...row.children].map(cellText).join("|"),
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

  // What is saved can differ from what a line looks like: such characters show
  // as named marks, on unchanged and changed words alike, while scripts and
  // emoji that join their letters read as they are.
  it.each([
    same("of \u202E001 dollars", "of RLO001 dollars"),
    ["pay 100", "pay \u202E100", "pay 100", "pay RLO100"],
    same(
      "\u2067reversed\u2069 \u202Aa\u202C \u200E\u200F\u061C",
      "RLIreversedPDI LREaPDF LRMRLMALM",
    ),
    same("wo\u200Brd jo\u200Dined no\u200Cjoin wo\u2060rd", "woZWSPrd joZWJined noZWNJjoin woWJrd"),
    same(
      "soft\u00ADhyphen no\u00A0break\u202Fnarrow\uFEFF",
      "softSHYhyphen noNBSPbreakNNBSPnarrowZWNBSP",
    ),
    same(
      "nul\u0000 bell\u0007 nel\u0085 em\u2003space line\u2028end a\u2800b",
      "nulNUL bellU+0007 nelU+0085 emU+2003space lineLSEPend aU+2800b",
    ),
    same("hi\u{E0069}\u{E0067}\u{E006E}\u{E006F}\u{E0072}\u{E0065}", "hiTAG ignore"),
    // Tags behind a black flag that is not one of the real subdivision flags.
    same("\u{1F3F4}\u{E0072}\u{E006D}\u{E0072}\u{E0066}\u{E007F}", "\u{1F3F4}TAG rmrfU+E007F"),
    same(
      "x\u{E0101}\u{E0102} \u{1F600}\uFE0F\uFE0F a\uFE0F",
      "xU+E0101U+E0102 \u{1F600}\uFE0FU+FE0F aU+FE0F",
    ),
    same("a\uFE0F\u200D\u{1F600}", "aU+FE0FZWJ\u{1F600}"),
    // A joiner with nothing to join: Devanagari without a virama, after a waw.
    same("\u0915\u200D\u0915 \u0648\u200C\u0627", "\u0915ZWJ\u0915 \u0648ZWNJ\u0627"),
    same(
      "\u{1F469}\u200D\u{1F469}\u200D\u{1F467} \u{1F469}\u{1F3FD}\u200D\u{1F4BB} \u2764\uFE0F 1\uFE0F\u20E3",
    ),
    same("\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} flag"),
    same(
      "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645 \u0915\u094D\u200D\u0937 \u05E9\u05DC\u05D5\u05DD",
    ),
    // The joiner is unchanged, the word after it is not.
    ["\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", "\u0645\u06CC\u200C\u0631\u0648\u0645"],
    same("tab\there \u65E5\u672C\u3000\u8A9E"),
    // Right-to-left letters and digits that would read as "pay 200 B 100 A".
    ["pay \u05D0 100 \u05D1 200", "pay \u05D0 300 \u05D1 200"],
    // After a virama a joiner is wanted only before a letter of its own script.
    same(
      "\u0915\u094D\u200D\u0B95 \u0915\u094D\u200D\u093F \u0915\u094D\u200D\u094D",
      "\u0915\u094DZWJ\u0B95 \u0915\u094DZWJ\u093F \u0915\u094DZWJ\u094D",
    ),
    // A ZWJ joins emoji only into a known sequence, after a real emoji that
    // starts one; an emoji selector on a digit only makes a keycap.
    same(
      "\u{1F600}\u200D\u{1F600} 1\uFE0F\u200D\u{1F600} \u{1F600}\uFE0F\uFE0F\u200D\u{1F469}",
      "\u{1F600}ZWJ\u{1F600} 1U+FE0FZWJ\u{1F600} \u{1F600}\uFE0FU+FE0FZWJ\u{1F469}",
    ),
    same("\u00A9\u200D\u2640 1\uFE0F #\uFE0E", "\u00A9ZWJ\u2640 1U+FE0F #U+FE0E"),
    // Joiners that pile up, or sit between Arabic letters that join anyway.
    same(
      "\u0628\u200D\u200D\u0628 \u0628\u200D\u064E\u0628 \u0647\u200C\u200C\u0627",
      "\u0628ZWJZWJ\u0628 \u0628ZWJ\u064E\u0628 \u0647ZWNJZWNJ\u0627",
    ),
    // Variation selectors after Han can carry hidden bytes, one per letter.
    same("\u6F22\u{E0150}\u5B57\u{E0161} \u8C48\uFE00", "\u6F22U+E0150\u5B57U+E0161 \u8C48U+FE00"),
    // Scripts whose viramas take no joiner; an RLM between two letters.
    same(
      "\u0E01\u0E3A\u200D\u0E01 \u1000\u1039\u200D\u1000 \u05D0\u200F\u05D1\u200F\u05D2",
      "\u0E01\u0E3AZWJ\u0E01 \u1000\u1039ZWJ\u1000 \u05D0RLM\u05D1RLM\u05D2",
    ),
    // A word-end joiner only draws khanda ta after ta, or a chillu after the
    // consonants that have one, before a space, punctuation or the end; a man
    // takes no gender sign.
    same(
      "a\u09CD\u200D \u0995\u09CD\u200D \u09A4\u09CD\u200D1 \u{1F468}\u200D\u2640",
      "a\u09CDZWJ \u0995\u09CDZWJ \u09A4\u09CDZWJ1 \u{1F468}ZWJ\u2640",
    ),
    same("\u{1F3F3}\uFE0F\u200D\u{1F308}\u2764\uFE0F\u200D\u{1F525} \u{1F415}\u200D\u{1F9BA}"),
    // Combining marks stacked past what any script needs show as one mark.
    same(`a${"\u0301".repeat(50)}b e\u0301\u0302\u0303\u0304`, "a+50 marksb e+4 marks"),
    same("Tie\u0302\u0301ng Vie\u0323\u0302t \u0915\u093C\u093F\u0902"),
    // Scripts that need them: Mongolian variants, joiners after a virama or
    // coeng, Han variants, an RLM inside right-to-left text.
    same("\u1828\u180B\u1820\u180D \u1780\u17D2\u200D\u1780 \u0F40\u0F84\u200D\u0F40"),
    same("\uA98F\uA9C0\u200D\uA98F \u0D28\u0D4D\u200D \u09A4\u09CD\u200D"),
    same("\u05E9\u05DC\u05D5\u05DD\u200F \u05E2\u05D5\u05DC\u05DD!\u200F"),
    // A ZWNJ after a letter with harakat; a ZWJ that forces a joining form.
    same("\u0645\u06CC\u064E\u200C\u062E\u0648\u0627\u0647\u0645 \u0647\u200D \u200D\u0647"),
    // A ZWJ between letters that join anyway, an LRM or RLM not inside
    // right-to-left text, or a variant after a letter that has none.
    same(
      "\u0628\u200D\u0628 \u05E9\u200E\u05DC x\u200Fy a\u180B \u1780\u17D2\u200D\u0915 \u0915\u094D\u200D",
      "\u0628ZWJ\u0628 \u05E9LRM\u05DC xRLMy aU+180B \u1780\u17D2ZWJ\u0915 \u0915\u094DZWJ",
    ),
  ])("shows hidden and direction characters as named marks, case %#", (before, after, shownBefore = before, shownAfter = after) => {
    show(diffLines(before, after));
    const change = screen.getByRole("group", { name: "Change 1 of 1" });
    expect(rowsOf(change)).toEqual([`1||-|Removed: ${shownBefore}`, `|1|+|Added: ${shownAfter}`]);
    // Each mark names what it stands for on hover, and is set apart from the
    // text around it, as is each line, so no character reorders another.
    for (const mark of change.querySelectorAll<HTMLElement>("abbr[data-hidden]")) {
      expect(mark.title).toMatch(/U\+[0-9A-F]{4}/);
      expect(mark).toHaveAttribute("dir", "ltr");
    }
    // Each line takes its direction from its own text, apart from the others.
    for (const row of change.querySelectorAll("[data-diff]"))
      expect(row.querySelector("bdi")).not.toBeNull();
  });

  // The bidi algorithm can show the words of a line that mixes directions in
  // another order than they are saved in: such a line is marked, and the
  // saved order is one press away. A line in one direction is left alone.
  it.each([
    ["\u05D0 send 100 to Bob", true],
    ["\u05D0 delete then backup", true],
    ["\u05E9\u05DC\u05D5\u05DD New York \u05E2\u05D5\u05DC\u05DD", true],
    ["100\u05D0200", true],
    ["notes/\u05D0\u05D1/12-x", true],
    ["\u05E9\u05DC\u05D5\u05DD 100", true],
    // Right to left by bidi class, not only letters of the common scripts.
    ["pay \u05C0 100 \u05C0 200", true],
    ["pay \u061F 100 \u061F 200", true],
    ["pay \uFDFC 100 \uFDFC 200", true],
    ["pay \u0661\u0662 \u0663\u0664", true],
    ["pay \u{10900} 100 \u{10901} 200", true],
    ["pay \u{10A10} 100", true],
    ["pay \u{10D00} 100", true],
    ["pay \u05BE 100", true],
    // Numbers that are not decimal digits still sit left to right.
    ["\u05E9\u05DC\u05D5\u05DD \u00B2", true],
    ["\u05E9\u05DC\u05D5\u05DD \u216B", true],
    ["\u05E9\u05DC\u05D5\u05DD \u05E2\u05D5\u05DC\u05DD, \u05D8\u05D5\u05D1!", false],
    ["\u0645\u0631\u062D\u0628\u0627 \u0628\u0643\u0645", false],
    ["send 100 to Bob", false],
  ] as const)("marks a line whose words may show out of saved order: %s", (text, mixed) => {
    show(diffLines("", text));
    const row = document.querySelector<HTMLElement>('[data-diff="added"]');
    const mark = row?.querySelector<HTMLElement>("[data-bidi]");
    if (!mixed) {
      expect(mark).toBeNull();
      expect(screen.queryByRole("button", { name: "Saved order" })).toBeNull();
      return;
    }
    expect(mark?.title).toMatch(/order/);
    const toggle = screen.getByRole("button", { name: "Saved order" });
    expect(row?.querySelector("bdi")).toHaveAttribute("dir", "auto");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    // Shown strictly left to right, character by character, as saved.
    expect(row?.querySelector("bdi")).toHaveAttribute("dir", "ltr");
  });

  it.each([
    ["pay p\u0430ypal now", ["p\u0430ypal"], /Latin and Cyrillic/],
    [
      "\u03BFne \u043Fp\u0438\u0432\u0435\u0442",
      ["\u03BFne", "\u043Fp\u0438\u0432\u0435\u0442"],
      /Latin and (Greek|Cyrillic)/,
    ],
    ["pay 1\u041E\u041E0 now", ["1\u041E\u041E0"], /digits and Cyrillic/],
    [
      "\u043F\u0440\u0438\u0432\u0435\u0442 \u03BA\u03B1\u03BB\u03B7\u03BC\u03AD\u03C1\u03B1 \u0394x \u03BCm caf\u00E9 \u0424 2",
      [],
      /./,
    ],
  ])("flags a word that mixes Latin letters with Cyrillic or Greek look-alikes: %s", (text, words, says) => {
    show(diffLines("", text));
    const flagged = [...document.querySelectorAll<HTMLElement>("[data-mixed]")];
    expect(flagged.map((word) => word.textContent)).toEqual(words);
    for (const word of flagged) expect(word.title).toMatch(says);
  });

  it("copies the characters that were saved, not the names of their marks", () => {
    show(diffLines("pay 100", "pay \u202E100 \u{1F600}\u200D\u{1F600}"));
    const added = document.querySelector<HTMLElement>('[data-diff="added"]');
    if (!added) throw new Error("no added row");
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('[role="group"]') as Node);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    const copied = new Map<string, string>();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.assign(event, {
      clipboardData: { setData: (type: string, data: string) => copied.set(type, data) },
    });
    added.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(copied.get("text/plain")).toBe("pay 100\npay \u202E100 \u{1F600}\u200D\u{1F600}");

    // A copy something else already handled is left to it.
    copied.clear();
    const handled = new Event("copy", { bubbles: true, cancelable: true });
    Object.assign(handled, {
      clipboardData: { setData: (type: string, data: string) => copied.set(type, data) },
    });
    handled.preventDefault();
    added.dispatchEvent(handled);
    expect(copied.size).toBe(0);
  });

  it("unfolds the unchanged lines between changes in place, and moves the focus to them", () => {
    show();
    expect(rowsOf(document.body).some((row) => row.endsWith("|line 20"))).toBe(false);
    expect(screen.getByRole("button", { name: /show 1 unchanged line$/i })).toBeInTheDocument();
    const fold = screen.getByRole("button", { name: /show 29 unchanged lines/i });
    fireEvent.click(fold);
    expect(fold).not.toBeInTheDocument();
    const unfolded = screen.getByRole("group", { name: /unchanged lines/i });
    expect(rowsOf(unfolded)).toHaveLength(29);
    expect(rowsOf(unfolded)).toContain("20|20||line 20");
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
