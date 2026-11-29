/**
 * The hidden copy of a text area that finds where its caret is drawn: it must
 * wrap text as the area does, so it takes the area's inner width, which a
 * scrollbar takes room from.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { textareaCaretRect } from "@/lib/ui/caret-rect";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("textareaCaretRect", () => {
  it("wraps in the area's inner width, not counting a scrollbar", () => {
    const area = document.createElement("textarea");
    area.style.boxSizing = "border-box";
    area.style.width = "300px";
    area.style.border = "1px solid";
    area.style.padding = "8px";
    // A 15px scrollbar: the inner width (padding included) is 300 - 2 - 15.
    Object.defineProperty(area, "clientWidth", { value: 283 });
    area.value = "related: [[Lau";
    document.body.append(area);
    const widths: string[] = [];
    const append = document.body.append.bind(document.body);
    vi.spyOn(document.body, "append").mockImplementation((...nodes) => {
      for (const n of nodes) if (n instanceof HTMLElement) widths.push(n.style.width);
      append(...nodes);
    });
    textareaCaretRect(area, area.value.length);
    expect(widths).toEqual(["285px"]);
  });
});
