import { fireEvent, render, screen } from "@solidjs/testing-library";
import { expect, it } from "vitest";
import { ConflictCompare } from "@/components/notes/ConflictCompare";

it("says what the marks leave out, and can show a mixed line in its saved order", async () => {
  const mine = Array.from({ length: 5000 }, (_, i) => `line ${i}`);
  const theirs = mine.map((line) => `${line}, \u05D0\u05D1 now`);
  const versions = () => Promise.resolve({ mine: mine.join("\n"), theirs: theirs.join("\n") });
  render(() => <ConflictCompare versions={versions} />);

  expect(await screen.findByText(/this is approximate/)).toBeInTheDocument();
  const line = () => document.querySelector("[data-diff] bdi");
  expect(line()).toHaveAttribute("dir", "auto");
  fireEvent.click(screen.getByRole("button", { name: "Saved order" }));
  expect(line()).toHaveAttribute("dir", "ltr");
});
