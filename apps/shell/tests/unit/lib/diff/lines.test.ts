import { describe, expect, it } from "vitest";
import { changedBlocks, type DiffRow, diffLines, type LineDiff } from "@/lib/diff/lines";
import { markLine } from "@/lib/diff/marked";

const SIGN = { equal: " ", added: "+", removed: "-" } as const;
const allRows = (diff: LineDiff) => diff.sections.flatMap((s) => [...s.rows]);
const shown = (row: DiffRow) =>
  row.kind === "edited" ? `~${row.removed}>${row.text}` : SIGN[row.kind] + row.text;

/** The sections as text: a fold as its size, a hunk as its signed lines. */
const outline = (diff: LineDiff) =>
  diff.sections.map((s) => (s.kind === "fold" ? s.rows.length : s.rows.map(shown).join("|")));

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `l${i + 1}`);
/** `n` numbered lines, with some replaced (by line number). */
const lines = (n: number, replaced: Record<number, string> = {}) =>
  numbered(n)
    .map((line, i) => replaced[i + 1] ?? line)
    .join("\n");

describe("diffLines", () => {
  it.each([
    ["the same", "a\nb\n", "a\nb\n", false],
    ["CRLF to LF", "a\r\nb\r\n", "a\nb\n", true],
    ["a lone CR to LF", "a\rb", "a\nb", true],
    ["with a line changed as well", "a\r\nb\r\n", "a\nc\n", true],
    ["a line added that ends as the rest do", "a\r\n", "a\r\nb\r\n", false],
    ["a line added that ends its own way", "a\n", "a\nb\r\n", true],
  ])("says when line endings change, which no line shows: %s", (_name, before, after, changed) => {
    expect(diffLines(before, after).lineEndings).toBe(changed);
  });

  it.each<[string, string, string, ReadonlyArray<number | string>]>([
    ["both empty", "", "", []],
    ["identical", "a\nb\n", "a\nb\n", []],
    ["only the line endings differ (CRLF, lone CR)", "a\r\nb\rc", "a\nb\nc", []],
    ["from empty", "", "a\nb", ["+a|+b"]],
    ["to empty", "a\nb", "", ["-a|-b"]],
    ["a trailing newline added", "a", "a\n", [" a|+"]],
    ["a trailing newline removed", "a\n", "a", [" a|-"]],
    ["a line added before the trailing newline", "a\n", "a\nb\n", [" a|+b| "]],
    ["an edit in a CRLF note", "a\r\nb\r\n", "a\r\nc\r\n", [" a|-b|+c| "]],
    [
      "a replaced block lists what it removes first",
      "a\nb\nz",
      "c\nd\ne\nz",
      ["-a|-b|+c|+d|+e| z"],
    ],
    [
      "three lines of context, and the rest folded at both ends",
      lines(20),
      lines(20, { 10: "x" }),
      [6, " l7| l8| l9|-l10|+x| l11| l12| l13", 7],
    ],
    [
      "no fold where the context reaches the end",
      lines(5),
      lines(5, { 3: "x" }),
      [" l1| l2|-l3|+x| l4| l5"],
    ],
    [
      "six unchanged lines between two changes join them",
      lines(8),
      lines(8, { 1: "x", 8: "y" }),
      ["-l1|+x| l2| l3| l4| l5| l6| l7|-l8|+y"],
    ],
    [
      "seven unchanged lines between two changes fold",
      lines(9),
      lines(9, { 1: "x", 9: "y" }),
      ["-l1|+x| l2| l3| l4", 1, " l6| l7| l8|-l9|+y"],
    ],
  ])("%s", (_name, before, after, expected) => {
    const diff = diffLines(before, after);
    expect(outline(diff)).toEqual(expected);

    // The count, and the line numbers, agree with what is shown.
    const rows = allRows(diff);
    const hunks = diff.sections.flatMap((s) => (s.kind === "hunk" ? [s.number] : []));
    expect(hunks).toEqual(hunks.map((_, i) => i + 1));
    expect(diff.hunks).toBe(hunks.length);
    const befores = rows.flatMap((r) => ("before" in r ? [r.before] : []));
    const afters = rows.flatMap((r) => ("after" in r ? [r.after] : []));
    expect(befores).toEqual(befores.map((_, i) => i + 1));
    expect(afters).toEqual(afters.map((_, i) => i + 1));

    // Nothing is lost: each side reads back whole.
    if (expected.length > 0) {
      const side = (key: "before" | "after") =>
        rows
          .filter((r) => key in r)
          .map((r) => (key === "before" && r.kind === "edited" ? r.removed : r.text))
          .join("\n");
      expect(side("before")).toBe(before.replace(/\r\n?/g, "\n"));
      expect(side("after")).toBe(after.replace(/\r\n?/g, "\n"));
    }
  });

  /** What is marked in each changed line: its words, signed, or null for a
   *  line that is new or gone as a whole. */
  const marks = (diff: LineDiff) =>
    allRows(diff)
      .filter((r) => r.kind !== "equal")
      .map((r) =>
        r.kind === "edited"
          ? markLine(r)
              .pieces.filter((p) => p.kind !== "equal")
              .map((p) => (p.kind === "added" ? "+" : "-") + p.text)
          : null,
      );

  it.each<[string, string, string, ReadonlyArray<ReadonlyArray<string> | null>]>([
    [
      "one word in a paragraph",
      "run it on port 3000 now",
      "run it on port 3007 now",
      [["-3000", "+3007"]],
    ],
    ["words only added", "run it", "run it again", [["+ again"]]],
    [
      "a line is paired with the one most like it, not the one at its place",
      "keep one thing\nkeep two things",
      "a new line\nkeep one thing now\nkeep two things now",
      [null, ["+ now"], ["+ now"]],
    ],
    [
      "a phrase for a phrase, in one place",
      "Season from tab two.",
      "Season with salt.",
      [["-from tab two", "+with salt"]],
    ],
    ["only spaces, beside a word", "a b", "a  b", [["- ", "+  "]]],
    ["only spaces, with no word to share", "--- ", "---", [["- "]]],
    ["only spaces, on a blank line", "   \nz", "\nz", [["-   "]]],
    ["only spaces, joining two words", "a b", "ab", [["-a b", "+ab"]]],
    ["an accent, with its letter", "a cafe", "a cafe\u0301", [["-cafe", "+cafe\u0301"]]],
    ["lines that share no words", "Alpha beta.", "- Gamma delta.", [null, null]],
  ])("marks what changed within a line: %s", (_name, before, after, expected) => {
    expect(marks(diffLines(before, after))).toEqual(expected);
  });

  it("opens a long note quickly, however much of it changed", () => {
    const long = Array.from({ length: 5000 }, (_, i) => `- item ${i} of the list, as it stands`);
    const few = [...long];
    few[10] = "- item ten";
    few[2500] = "- the middle";
    few.push("- the end");
    const started = performance.now();
    const some = diffLines(long.join("\n"), few.join("\n"));
    expect(some.hunks).toBe(3);
    expect(some.approximate).toBe(false);

    // Every line different: one block replaced, its words marked only so far.
    const every = diffLines(long.join("\n"), long.map((l) => `${l}, changed`).join("\n"));
    expect(every.hunks).toBe(1);
    expect(every.approximate).toBe(true);
    expect(marks(every)[0]).toEqual(["+, changed"]);
    expect(marks(every).at(-1)).toBeNull();

    // Long paragraphs, all reworded.
    const paragraph = (w: string) => Array.from({ length: 300 }, (_, i) => `${w}${i}`).join(" - ");
    const texts = (w: string) => Array.from({ length: 300 }, (_, i) => paragraph(`${w}${i}x`));
    const reworded = diffLines(texts("a").join("\n"), texts("b").join("\n"));
    expect(marks(reworded).at(-1)).toBeNull();

    // The same in many places at once: they share one budget.
    const block = (w: string, i: number, size: number) =>
      [
        `kept ${i}`,
        ...texts(w)
          .slice(0, 10)
          .map((line) => line.slice(0, size)),
      ].join("\n");
    const places = (w: string, size: number) =>
      Array.from({ length: 40 }, (_, i) => block(w, i, size)).join("\n");
    // It is the budget that ran out: the same lines, short, are all compared.
    expect(diffLines(places("a", 400), places("b", 400)).approximate).toBe(true);
    expect(diffLines(places("a", 8), places("b", 8)).approximate).toBe(false);
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("keeps lines that stay in place unchanged past the edits it works out one by one", () => {
    // Long lines, so that marking the unchanged ones would use up the room.
    const before = Array.from({ length: 10_000 }, (_, i) => `${"word ".repeat(20)}${i}`);
    const after = before.map((l, i) => (i % 5 === 0 ? `${l} x` : l));
    const diff = diffLines(before.join("\n"), [...after, "end"].join("\n"));
    expect(diff.approximate).toBe(true);
    expect(allRows(diff).filter((r) => r.kind === "equal")).toHaveLength(8000);
    expect(marks(diff)[0]).toEqual(["+ x"]);
    expect(marks(diff).filter((m) => m?.[0] === "+ x").length).toBeGreaterThan(200);
  });

  it("finds the lines that stayed between changes too many to line up", () => {
    // Each change moves the lines after it along, so none is at its old place.
    const before = Array.from({ length: 4000 }, (_, i) => [`kept ${i}`, `old${i}`]).flat();
    const after = Array.from({ length: 4000 }, (_, i) => [
      `kept ${i}`,
      `new${i}`,
      `more${i}`,
    ]).flat();
    const diff = diffLines(before.join("\n"), after.join("\n"));
    const changed = allRows(diff).filter((r) => r.kind !== "equal");
    expect(changed.some((r) => r.text.startsWith("kept"))).toBe(false);
  });
});

describe("changedBlocks", () => {
  /** Each block as its two sides, each line with its changed words in []. */
  const sides = (before: string, after: string) =>
    changedBlocks(before, after).map((block) =>
      (["added", "removed"] as const).map((other) =>
        (other === "added" ? block.removed : block.added)
          .map((row) =>
            markLine(row)
              .pieces.filter((p) => p.kind !== other)
              .map((p) => (p.kind === "equal" ? p.text : `[${p.text}]`))
              .join(""),
          )
          .join("|"),
      ),
    );

  // A word diff run together read "Season [from][with] [tab two][salt]":
  // each side keeps its own words, in order.
  it.each<[string, string, string, ReadonlyArray<ReadonlyArray<string>>]>([
    ["nothing changed", "a\nb", "a\nb", []],
    [
      "a line reworded reads as two sentences",
      "# Soup\nSeason from tab two.",
      "# Soup\nSeason with salt.",
      [["Season [from tab two].", "Season [with salt]."]],
    ],
    ["a line added", "a\nc", "a\nb\nc", [["", "[b]"]]],
    ["a line removed", "a\nb\nc", "a\nc", [["[b]", ""]]],
    [
      "two places far apart are two blocks",
      "x\n1\n2\n3\n4\n5\n6\n7\n8\ny",
      "X\n1\n2\n3\n4\n5\n6\n7\n8\nY",
      [
        ["[x]", "[X]"],
        ["[y]", "[Y]"],
      ],
    ],
  ])("%s", (_name, before, after, expected) => {
    expect(sides(before, after)).toEqual(expected);
  });
});
