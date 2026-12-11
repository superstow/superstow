import { describe, expect, it } from "vitest";
import { revealer } from "@/lib/diff/hidden";

describe("revealer", () => {
  // One proposal's body goes through it whole on the queue card and the note
  // page, so a long one full of marks must not freeze the page.
  it.each([
    ["stacked marks", "á́́́ "],
    ["mixed-script words and hidden spaces", "pаy​ "],
    ["tag flags", "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}\u{E0061} "],
  ])("reveals half a million characters of %s in linear time", (_, unit) => {
    const text = unit.repeat(Math.ceil(500_000 / unit.length));
    const started = performance.now();
    const parts = revealer(text, { multiline: true })();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(parts.length).toBeGreaterThan(text.length / unit.length);
  });
});
