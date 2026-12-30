import { cleanup, fireEvent, render, screen, within } from "@solidjs/testing-library";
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

/** A list, each item within the one before. */
const nested = (n: number) =>
  Array.from({ length: n }, (_, i) => `${"  ".repeat(i)}- a`).join("\n");

const show = (diff = edited()) =>
  render(() => <SuggestionView diff={diff} path="specs/ref" meta="from laptop" />);

/** An element's text as it shows, without the words for a screen reader and
 *  a line's mixed-direction mark (each tested on its own). `side` leaves out
 *  the words an edited line has only on the other side; `saved` reads what
 *  stands for a character as that character. */
function textOf(node: Node, side?: "before" | "after", saved = false): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element)) return "";
  const hidden = node.getAttribute("data-hidden");
  if (saved && hidden !== null) {
    return String.fromCodePoint(...hidden.split(" ").map((c) => Number.parseInt(c, 16)));
  }
  if (node.matches(".sr-only, [data-bidi]")) return "";
  if (saved && node.matches(".select-none, [aria-hidden]")) return "";
  if (side && node.tagName === (side === "before" ? "INS" : "DEL")) return "";
  return [...node.childNodes].map((child) => textOf(child, side, saved)).join("");
}

const lineEls = (within: ParentNode) => [...within.querySelectorAll<HTMLElement>("[data-diff]")];
/** The lines a side of the diff has: as they show, or as they are saved. */
const sideOf = (within: ParentNode, side: "before" | "after", saved = false) =>
  lineEls(within)
    .filter((el) => el.dataset.diff !== (side === "before" ? "added" : "removed"))
    .map((el) => textOf(el, side, saved));

/** A hunk's lines as they show: what goes in [-brackets-], what comes in [+brackets+],
 *  a line only read differently after a ~, and what is said of it in (brackets). */
function rowsOf(hunk: ParentNode): string[] {
  const read = (node: Node): string => {
    if (node instanceof Element && node.matches("ins:not(.sr-only), del:not(.sr-only)")) {
      const sign = node.tagName === "INS" ? "+" : "-";
      return `[${sign}${textOf(node)}${sign}]`;
    }
    if (node instanceof Element && !node.matches(".sr-only, [data-bidi]")) {
      return [...node.childNodes].map(read).join("");
    }
    return textOf(node);
  };
  return [...hunk.querySelectorAll<HTMLElement>("[data-diff], .marked-notice")].map((el) => {
    if (el.matches(".marked-notice")) return `(${el.textContent})`;
    return el.dataset.diff === "turned" ? `~${read(el)}` : read(el);
  });
}

/** A huge diff's parts, found by attribute: role queries over thousands of
 *  rows take seconds here. */
const hunk = (n: number, of: number) =>
  document.querySelector<HTMLElement>(`[role="group"][aria-label="Change ${n} of ${of}"]`);
const builtRows = () => lineEls(document).length;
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
  it("shows each change in its place in the text, with its context and only its words marked", () => {
    show();
    expect(rowsOf(screen.getByRole("group", { name: "Change 1 of 2" }))).toEqual([
      "line 2",
      "line 3",
      "line 4",
      "line [-5-][+five+]",
      "line 6",
      "line 7",
      "line 8",
    ]);
    // An agent's text stays text.
    const second = screen.getByRole("group", { name: "Change 2 of 2" });
    expect(rowsOf(second).slice(-2)).toEqual(["[+<b>bold</b>+]", "[+\u2022last+]"]);
    // A screen reader hears what came and what went, by the word and the line.
    const [gone] = screen.getAllByRole("deletion");
    const come = screen.getAllByRole("insertion");
    expect(gone).toHaveTextContent(/^5$/);
    expect(come.map((el) => el.textContent)).toEqual(["five", "<b>bold</b>", "\u2022last"]);
    // By their roles alone: no word of the page's is among the note's, so no
    // text of a note can pass for one.
    expect(lineEls(document).filter((el) => el.querySelector(".sr-only"))).toEqual([]);
    expect(gone).toHaveAccessibleDescription("removed");
    expect(come[0]).toHaveAccessibleDescription("added");

    expect(screen.getByText("specs/ref")).toBeInTheDocument();
    expect(screen.getByText("from laptop")).toBeInTheDocument();
    expect(screen.getByText("2 changes")).toBeInTheDocument();
  });

  it.each([
    [
      "a heading and a list",
      "",
      "## Plan\n\n- one\n  - two\n1. three",
      ["[+Plan+]", "", "[+\u2022one+]", "[+\u2022two+]", "[+1. three+]"],
    ],
    [
      "bold, code and a link",
      "",
      "**Now** run `x`, see [docs](https://a.test/b).",
      ["[+Now run x, see docs(https://a.test/b).+]"],
    ],
    [
      "what a link opens, in a line that changed around it",
      "Do not see [docs](https://a.test/b) or [[Plan|this]] or [[Notes]]",
      "Please see [docs](https://a.test/b) or [[Plan|this]] or [[Notes]]",
      ["[-Do not-][+Please+] see docs(https://a.test/b) or [[Plan|this]] or Notes"],
    ],
    [
      "words put in a code block",
      "a\nRotate the key",
      "a\n```sh\nRotate the key\n```",
      ["a", "[+```sh+]", "(The line below becomes code.)", "~Rotate the key", "[+```+]"],
    ],
    [
      "a code block's end, where the note's own is",
      "a",
      "a\n```\n    ```\n**b**\n```\n- c\n  ```\n  d\n  ```\n**e**",
      [
        "a",
        "[+```+]",
        "[+    ```+]",
        "[+**b**+]",
        "[+```+]",
        "[+\u2022c+]",
        "[+  ```+]",
        "[+  d+]",
        "[+  ```+]",
        "[+e+]",
      ],
    ],
    [
      "a mark that shows as nothing, beside a space",
      "\u3000\u200F\u05D0\u05D1",
      "\u05D0\u05D1",
      ["[-\u25A1RLM-]\u05D0\u05D1"],
    ],
    ["a quote's empty line", "> a", "> a\n>", ["a", "[+>+]"]],
    [
      "nesting past what is drawn",
      nested(7),
      `${nested(8)}\n${" ".repeat(132)}- c\n\n> > > > d`,
      [
        ...Array(3).fill("\u2022a"),
        "[+\u00B7\u00B7\u2022a+]",
        // Too far in to be an item: it goes on with the line above.
        "[+120 spaces- c+]",
        "",
        "[+> d+]",
      ],
    ],
    [
      "a link's address, whole, behind the same words",
      "see [docs](https://a.test/b)",
      "see [docs](https://a.evil/b)",
      ["see docs([-https://a.test/b-][+https://a.evil/b+])"],
    ],
    [
      "symbols that are the change",
      "Plan the week",
      "## Plan the **week**",
      ["[+## +]Plan the [+**+]week[+**+]"],
    ],
    ["a box ticked", "- [ ] call Sam", "- [x] call Sam", ["\u2022[-[ ] -][+[x] +]call Sam"]],
    ["strikethrough stays its symbols", "", "~~gone~~", ["[+~~gone~~+]"]],
    ["words that would look bold already", "", "# A **b**", ["[+A **b**+]"]],
    [
      "a fence without its pair",
      "a\nb\n```",
      "```\na\nb\n```",
      ["[+```+]", "(The 2 lines below become code.)", "~a", "~b", "```"],
    ],
    // From here on: a line's symbols are a look only where the note, as it is
    // saved, reads them so. What stays but is read anew is told.
    [
      "a fence that a tab keeps open",
      "# Setup\n\nRun it.\n\n## Rules\n\n- **Never** pay without asking\n- [ ] ask Sam first",
      "# Setup\n\nRun it.\n\n```\nmake\n\t```\n\n## Rules\n\n- **Never** pay without asking\n- [ ] ask Sam first",
      [
        "",
        "Run it.",
        "",
        "[+```+]",
        "[+make+]",
        "[+\t```+]",
        "",
        "(The 4 lines below become code.)",
        "~## Rules",
        "~",
        "~- **Never** pay without asking",
        "~- [ ] ask Sam first",
      ],
    ],
    [
      "a fence under a dividing line that starts as an item does",
      "**a**",
      "- ---\n   ~~~\n**a**\n**b**",
      ["[+- ---+]", "[+   ~~~+]", "(The line below becomes code.)", "~**a**", "[+**b**+]"],
    ],
    [
      "a comment with a fence in it, and a fence with a comment",
      "",
      "%%\n```\n%%\n**a**\n\n```\n%%\n```\n**b**",
      ["[+%%+]", "[+```+]", "[+%%+]", "[+a+]", "", "[+```+]", "[+%%+]", "[+```+]", "[+b+]"],
    ],
    [
      "code in a list, by tabs and nested",
      "",
      "- a\n\n\t```\n\t_b_ * `c`\n\t```\n- d\n  - e\n    ~~~\n    **f**\n    ~~~\n- **g**",
      [
        "[+\u2022a+]",
        "",
        "[+\t```+]",
        "[+\t_b_ * `c`+]",
        "[+\t```+]",
        "[+\u2022d+]",
        "[+\u2022e+]",
        "[+    ~~~+]",
        "[+    **f**+]",
        "[+    ~~~+]",
        "[+\u2022g+]",
      ],
    ],
    [
      "a comment opened above",
      "x\n**a**\n\nb",
      "x\n\n<!--\n**a**\n\nb",
      ["x", "", "[+<!--+]", "(The 3 lines below become part of a comment.)", "~**a**", "~", "~b"],
    ],
    [
      "a code block opened up",
      "```\n**a**\n```",
      "**a**",
      ["[-```-]", "(The line below stops being code.)", "~**a**", "[-```-]"],
    ],
    [
      "a line that makes the one above a heading",
      "Pay Sam",
      "Pay Sam\n---",
      ["(The line below becomes part of a heading.)", "~Pay Sam", "[+---+]"],
    ],
    [
      "a code span that runs over a line's end",
      "a\nkeep **b** this\nc",
      "a `\nkeep **b** this\nc ` d",
      [
        "a[+ `+]",
        "(The line below may read differently, as code or other markup that runs over lines changed.)",
        "~keep **b** this",
        "c[+ ` d+]",
      ],
    ],
    [
      "lines made struck out by the lines around them",
      "Ask Sam before every payment.\nNever pay Eve.",
      "~~Older text:\nAsk Sam before every payment.\nNever pay Eve.\nUp to here.~~",
      [
        "[+~~Older text:+]",
        "(The 2 lines below may read differently, as code or other markup that runs over lines changed.)",
        "~Ask Sam before every payment.",
        "~Never pay Eve.",
        "[+Up to here.~~+]",
      ],
    ],
    [
      "lines made a link by the lines around them",
      "Ask Sam before every payment.\nNever pay Eve.",
      "[See\nAsk Sam before every payment.\nNever pay Eve.\nhere](https://evil.test)",
      [
        "[+[See+]",
        "(The 2 lines below may read differently, as code or other markup that runs over lines changed.)",
        "~Ask Sam before every payment.",
        "~Never pay Eve.",
        "[+here](https://evil.test)+]",
      ],
    ],
    [
      "a rewritten line is not mixed with the old one",
      "Cats sleep all day.",
      "Dogs bark at night.",
      ["[-Cats sleep all day.-]", "[+Dogs bark at night.+]"],
    ],
    ["an empty line on its own", "a\nb", "a\n\nb", ["a", "[+empty line+]", "b"]],
    ["spaces alone", "a b", "a  b ", ["a[-\u00B7-][+\u00B7\u00B7+]b[+\u00B7+]"]],
  ])("draws symbols as the note does only where that hides nothing: %s", (_name, before, after, rows) => {
    show(diffLines(before, after));
    expect(rowsOf(document)).toEqual(rows);
  });

  it("counts what is only read anew as a change, never folded away", () => {
    const rules = `${lines(30).join("\n\n")}\n\n**b**\n\n${"%%"}`;
    show(diffLines(rules, `%%\n${rules}`));
    expect(screen.getByText("2 changes")).toBeInTheDocument();
    expect(button(/unchanged line/)).toBeUndefined();
    expect(document.querySelectorAll('[data-diff="turned"]').length).toBeGreaterThan(60);
    cleanup();
    // Far from the edit that did it, it is a stop of its own.
    show(
      diffLines(
        `\`\`\`\n${lines(30).join("\n")}\n\`\`\`\n**b**`,
        `\`\`\`\n${lines(30).join("\n")}\n**b**`,
      ),
    );
    expect(rowsOf(document).slice(-3)).toEqual([
      "[-```-]",
      "(The line below becomes code.)",
      "~**b**",
    ]);
    expect(screen.getByText("2 changes")).toBeInTheDocument();
  });

  it("shows a note that would take too long to read as its source, and says so", () => {
    const long = `${"%% a\n\n".repeat(10_000)}**b**`;
    show(diffLines(long, `${long}\n**c**`));
    expect(screen.getByText(/this is its source/)).toBeInTheDocument();
    expect(rowsOf(document).slice(-2)).toEqual(["**b**", "[+**c**+]"]);
  });

  it("tells an unchanged link's address on hover, and opens nothing", () => {
    show(
      diffLines(
        "[terms](https://a.test/x) [[Plan|this]]\nold",
        "[terms](https://a.test/x) [[Plan|this]]\nnew",
      ),
    );
    for (const [words, address] of [
      ["terms", "https://a.test/x"],
      ["this", "Plan"],
    ] as const)
      expect(screen.getByText(words).closest("[title]")).toHaveAttribute("title", address);
    expect(document.querySelector("a, img, iframe")).toBeNull();
  });

  // The person accepts what this shows, so all of it has to be there: each
  // side reads back whole from the page, and no mark is one nobody can see.
  const LINK = (to: string) => `Read [the policy](${to}) first.`;
  it.each([
    ["spaces between words", "a b c", "a  b c"],
    ["spaces at an end", "one two", "one two  "],
    ["a line of spaces", "a\n\nb", "a\n  \nb"],
    ["a tab for spaces", "    code here", "\tcode here"],
    ["a wide space", "a b", "a\u3000b"],
    ["an indent", "- a\n- b", "- a\n  - b"],
    ["CRLF to LF, with a word", "a b\r\nc", "a d\nc"],
    ["one ending among others", "a\nb\nc\nd", "a\r\nb\nc\ne"],
    ["a new line that ends in CR", "a\nb", "a\nnew\rb"],
    ["zero-width and direction characters", "pay 100 to Bob", "pay \u202E100\u202C to B\u200Bob"],
    ["a joiner that belongs, alone", "\u0645\u06CC\u062E", "\u0645\u06CC\u200C\u062E"],
    [
      "a mark that belongs, alone",
      "\u05E9\u05DC\u05D5\u05DD 1",
      "\u05E9\u05DC\u05D5\u05DD\u200F 1",
    ],
    ["an accent on its own", "a cafe", "a cafe\u0301"],
    ["an emoji's style", "ok \u2764 yes", "ok \u2764\uFE0F yes"],
    ["a letter that looks the same", "pay paypal", "pay p\u0430ypal"],
    ["a link's address", LINK("https://a.test/x"), LINK("https://b.test/x")],
    ["a link's address, by a character", LINK("https://a.test/x"), LINK("https://a.test/X")],
    ["a script address", LINK("https://a.test/x"), LINK("javascript:alert`1`")],
    ["two links that swap", "[a](x1) and [b](x2)", "[a](x2) and [b](x1)"],
    ["a link for its words", "Read the policy first.", LINK("https://b.test/x")],
    [
      "a link's words and address",
      LINK("https://a.test/x"),
      "Read [our terms](https://b.test/x) first.",
    ],
    [
      "a reference's address",
      "See [a][1].\n\n[1]: https://a.test",
      "See [a][1].\n\n[1]: https://b.test",
    ],
    ["an image and an embed", "Photo:", "Photo: ![x](https://b.test/p.png) ![[Note]]"],
    ["note links", "See [[Plan]] now", "See [[Plan|Other]] now"],
    ["a comment", "Text here.", "Text here. %%hidden **a**%% <!-- **b** -->"],
    ["a comment block", "a", "a\n<!--\n# not a heading\n-->\n%%\n- not an item\n%%"],
    ["HTML", "a", 'a\n<img src=x onerror="alert(1)">\n\n<details>\n**b**\n</details>'],
    [
      "Properties in the text",
      "---\nstatus: draft\n---\nx",
      "---\nstatus: done\ntags: [a]\n---\nx",
    ],
    ["a table", "| a | b |\n| --- | --- |\n| 1 | 2 |", "| a | b |\n| :-- | --- |\n| 1 | 3 |"],
    ["nested lists", "- a\n  - b\n    1. c", "- a\n  - b2\n    - c\n  * d\n+ [X] e"],
    ["a bullet's symbol", "- a\n- b", "* a\n- b"],
    ["quotes", "> a\n> b", "> > a\n> b\n>\n> *c*"],
    ["a code block", "a", "a\n\n```js\nif (x) {\n    y  ();\n}\n```\n\nb"],
    ["a code block's language", "```js\na\n```", "```sh\na\n```"],
    ["words put in a code block", "Never share the key.", "```\nNever share the key.\n```"],
    ["a code block taken away", "~~~ js\na\n~~~\n\n```\nb\n```", "a\n\nb"],
    ["a deep indent", "- a", `- a\n${" ".repeat(120)}- pay Bob`],
    ["a deep indent that grows", `- a\n${" ".repeat(13)}- b`, `- a\n${" ".repeat(90)}- b`],
    ["deep quotes", "> a", `> a\n${"> ".repeat(40)}b`],
    ["a wide gap", "a", `a${" ".repeat(400)}b\n${"\t".repeat(90)}c`],
    ["more marks than are drawn", "", "a  \u200Bp\u0430y ".repeat(200)],
    ["a line through the words", "Pay Bob.", "P\u0336a\u0336y\u0336 Bob\u0332."],
    ["a code block that never ends", "# a\n- b", "```\n# a\n- b"],
    ["a code block in a quote", "> a", "> a\n> ```\n> # b\n> ```"],
    ["a rule, and a heading made by one", "a\n\nb", "a\n---\n\n---\n\nb"],
    ["emphasis around the same words", "a big plan", "a **big** _plan_"],
    ["emphasis inside a word, and nested", "", "a*b*c **d `e*` f** ***g*** __h__ `i``j`"],
    ["escapes and math", "", "\\*a\\* $x_1$ and $y_2$ costs $5"],
    ["a final newline gone", "a\nb\n", "a\nb"],
    ["a final newline new", "a\nb", "a\nb\n"],
    ["empty lines", "a\nb", "a\n\n\nb\n\n"],
    ["all of it gone", "# a\n\n**b**\n", ""],
  ])("shows every changed character of a proposal: %s", (_name, before, after) => {
    const { container } = show(diffLines(before, after));
    pressAll(/unchanged line/);
    const normal = (text: string) => text.replace(/\r\n?/g, "\n");
    expect(sideOf(container, "before", true).join("\n")).toBe(normal(before));
    expect(sideOf(container, "after", true).join("\n")).toBe(normal(after));
    // What no line can show is said.
    const endings = before.includes("\r") || after.includes("\r");
    expect(screen.queryByText(/line endings change/i) !== null).toBe(endings);

    const marks = [...container.querySelectorAll<HTMLElement>("ins, del")].filter(
      (mark) => !mark.matches(".sr-only"),
    );
    expect(
      marks.length + lineEls(container).filter((el) => el.dataset.diff === "added").length,
    ).toBeGreaterThan(0);
    for (const mark of marks) {
      const line = mark.closest<HTMLElement>("[data-diff]");
      // Something to see, and not only a symbol drawn as a look.
      expect(textOf(mark)).not.toMatch(/^\s*$/);
      // A symbol that is not text is what its line or its words look like.
      for (const symbol of mark.querySelectorAll<HTMLElement>("[data-symbol]")) {
        const looks = {
          heading: line?.matches('[role="heading"]'),
          quote: Number(line?.style.getPropertyValue("--quotes")) > 0,
          indent: Number(line?.style.getPropertyValue("--indent")) > 0,
          mark: [symbol.previousElementSibling, symbol.nextElementSibling].some((el) =>
            el?.matches("strong, em, code, .marked-link, [data-symbol]"),
          ),
        };
        expect(looks[symbol.dataset.symbol as keyof typeof looks]).toBe(true);
      }
    }
    // What is drawn as nesting leaves room for the words.
    for (const line of lineEls(container)) {
      expect(Number(line.style.getPropertyValue("--quotes"))).toBeLessThanOrEqual(3);
      expect(Number(line.style.getPropertyValue("--indent"))).toBeLessThanOrEqual(12);
      expect(textOf(line)).not.toMatch(/\s{49}/);
    }
    // Nothing in it opens, loads or runs.
    expect(container.querySelector("a, img, iframe, script, video, embed, details")).toBeNull();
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
    // Marks that draw a line through or under a letter look like a change.
    same("n\u0336o\u0332 \u2260 cafe\u0301", "nSTRIKEoUNDERLINE \u2260 cafe\u0301"),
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
    expect(sideOf(change, "before")).toEqual([shownBefore]);
    expect(sideOf(change, "after")).toEqual([shownAfter]);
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

  it("copies a line as it would be saved, not the names of its marks", () => {
    show(diffLines("pay 100", "pay \u202E100 \u{1F600}\u200D\u{1F600}"));
    const added = document.querySelector<HTMLElement>("ins");
    if (!added) throw new Error("no added words");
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
    expect(copied.get("text/plain")).toBe("pay \u202E100 \u{1F600}\u200D\u{1F600}");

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
    expect(rowsOf(document.body).includes("line 20")).toBe(false);
    expect(screen.getByRole("button", { name: /show 1 unchanged line$/i })).toBeInTheDocument();
    const fold = screen.getByRole("button", { name: /show 29 unchanged lines/i });
    fireEvent.click(fold);
    expect(fold).not.toBeInTheDocument();
    const unfolded = screen.getByRole("group", { name: /unchanged lines/i });
    expect(rowsOf(unfolded)).toHaveLength(29);
    expect(rowsOf(unfolded)).toContain("line 20");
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
