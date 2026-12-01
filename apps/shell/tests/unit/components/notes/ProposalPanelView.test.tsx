/**
 * The proposal panel's header on a narrow screen: it wraps onto a second line
 * instead of pushing the change count and the time out of the panel, and the
 * count never shrinks. jsdom does no layout and applies no container queries,
 * so the markup is checked here and the rule that does the wrapping is read
 * from the stylesheet.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ProposalPanelView } from "@/components/notes/ProposalPanelView";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROPOSAL_CSS = resolve(HERE, "..", "..", "..", "..", "src", "styles", "proposal.css");

/** The declarations of the first rule for `selector` inside `css`. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  return match?.[1] ?? "";
}

/** The body of the `@container (max-width: ...)` block, if there is one. */
function narrowBlock(css: string): string {
  const start = css.search(/@container\s*\(max-width:\s*32rem\)\s*\{/);
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  return "";
}

function renderPanel() {
  render(() => (
    <ProposalPanelView
      agent="Claude Desktop"
      model="claude-sonnet-5-5"
      when="4 min ago"
      before="Plugins run in the main process."
      after="Plugins run in a separate process."
      canAccept
      onAccept={() => {}}
      onDiscard={() => {}}
    />
  ));
  return screen.getByTestId("note-proposal").querySelector("header") as HTMLElement;
}

describe("ProposalPanelView header", () => {
  it("marks the separator and the change count so a narrow panel can lay them out", () => {
    const head = renderPanel();
    const sep = head.querySelector(".note-proposal__sep");
    expect(sep).toHaveTextContent("·");
    expect(sep).toHaveAttribute("aria-hidden", "true");
    const count = head.querySelector(".note-proposal__count");
    expect(count).toHaveTextContent(/^\d+ changes?$/);
    expect(count).toHaveClass("shrink-0");
    expect(count).not.toHaveClass("truncate");
  });

  it("wraps the header in a narrow panel and drops the separator there", () => {
    const css = readFileSync(PROPOSAL_CSS, "utf8");
    expect(rule(css, ".note-proposal")).toMatch(/container-type:\s*inline-size/);
    const narrow = narrowBlock(css);
    expect(rule(narrow, ".note-proposal__head")).toMatch(/flex-wrap:\s*wrap/);
    expect(rule(narrow, ".note-proposal__sep")).toMatch(/display:\s*none/);
  });

  it("keeps one line in a wide panel", () => {
    const css = readFileSync(PROPOSAL_CSS, "utf8");
    expect(rule(css, ".note-proposal__head")).not.toMatch(/flex-wrap:\s*wrap/);
  });
});
