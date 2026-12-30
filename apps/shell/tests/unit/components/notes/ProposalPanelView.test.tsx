/**
 * The proposal panel: the agent's text with its hidden characters marked, and its
 * header on a narrow screen, which wraps onto a second line
 * instead of pushing the change count and the time out of the panel, and the
 * count never shrinks. jsdom does no layout and applies no container queries,
 * so the markup is checked here and the rule that does the wrapping is read
 * from the stylesheet.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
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

describe("ProposalPanelView", () => {
  it("shows hidden and direction characters in the agent's change and words as marks", () => {
    render(() => (
      <ProposalPanelView
        agent="Claude Desktop"
        model={"m\u200Bx"}
        when="4 min ago"
        summary={"sum\u202Emary"}
        before={"Plugins run\nin the main process."}
        after={"Plugins run\nin a sepa\u200Brate \u202Eprocess."}
        canAccept
        onAccept={() => {}}
        onDiscard={() => {}}
      />
    ));
    // Line breaks are the note's own and are not marked.
    expect(screen.getByTestId("note-proposal-diff").textContent).toContain(
      "sepaZWSPrate RLOprocess",
    );
    expect(screen.getByTestId("note-proposal-diff").textContent).not.toContain("U+000A");
    expect(screen.getByText(/^sum/)).toHaveTextContent("sumRLOmary");
    expect(screen.getByRole("banner")).toHaveTextContent("mZWSPx");
  });

  it("says when the change may show out of saved order, and shows the saved order", () => {
    render(() => (
      <ProposalPanelView
        agent="Agent"
        when="now"
        before={"pay \u05D0 100 \u05D1 200"}
        after={"pay \u05D0 300 \u05D1 200"}
        canAccept
        onAccept={() => {}}
        onDiscard={() => {}}
      />
    ));
    const toggle = screen.getByRole("button", { name: "Saved order" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("note-proposal-diff").querySelector("bdi")).toHaveAttribute(
      "dir",
      "ltr",
    );
  });

  it("says there is more for as long as its text is cut off, and opens all of it", () => {
    // jsdom does no layout: the sizes are set here, and told of as a browser would.
    const seen = new Map<Element, () => void>();
    class Observer {
      constructor(private readonly tell: () => void) {}
      observe = (el: Element) => void seen.set(el, this.tell);
      disconnect = () => {};
    }
    vi.stubGlobal("ResizeObserver", Observer);
    render(() => (
      <ProposalPanelView
        agent="Agent"
        when="now"
        before="a"
        after="b"
        reviewHref="/reviewing/edit/p1"
        canAccept
        onAccept={() => {}}
        onDiscard={() => {}}
      />
    ));
    vi.unstubAllGlobals();
    const box = screen.getByTestId("note-proposal-diff");
    const all = () => screen.queryByRole("link", { name: "See all the changes" });
    const sized = (el: Element | null, shows: number, holds: number) => {
      Object.defineProperty(box, "clientHeight", { configurable: true, value: shows });
      Object.defineProperty(box, "scrollHeight", { configurable: true, value: holds });
      if (el) seen.get(el)?.();
    };
    expect(all()).toBeNull();
    // Its text grows, then the box does.
    sized(box.firstElementChild, 256, 300);
    expect(all()).toHaveAttribute("href", "/reviewing/edit/p1");
    expect(box).not.toContainElement(all());
    box.scrollTop = 44;
    fireEvent.scroll(box);
    expect(all()).toBeInTheDocument();
    sized(box, 300, 300);
    expect(all()).toBeNull();
  });

  it.each([
    ["many lines", "**a** line\n".repeat(60_000), 200],
    ["one long line", "word ".repeat(320_000), 1],
    ["many places", null, 200],
  ])("draws only the start of a huge proposal, and leads to the rest: %s", (_name, text, most) => {
    const kept = Array.from({ length: 5000 }, (_, i) => `kept ${i}`);
    render(() => (
      <ProposalPanelView
        agent="A"
        when="now"
        before={text === null ? kept.join("\n") : "a"}
        after={text === null ? kept.join("\nnew\n") : `a\n${text}`}
        reviewHref="/reviewing/1"
        canAccept
        onAccept={() => {}}
        onDiscard={() => {}}
      />
    ));
    const panel = screen.getByTestId("note-proposal");
    const rows = panel.querySelectorAll("[data-diff]");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(most);
    expect(panel.textContent?.length).toBeLessThan(25_000);
    // No layout here, so nothing is cut off: it shows for what was not drawn.
    expect(screen.getByText(/more than fits here/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See all the changes" })).toBeInTheDocument();
  });

  it("copies the change without the words a screen reader hears", () => {
    const same = "word ".repeat(30);
    render(() => (
      <ProposalPanelView
        agent="Agent"
        when="now"
        before={`${same}one${same}two`}
        after={`${same}on\u200Be${same}tw\u200Bo`}
        canAccept
        onAccept={() => {}}
        onDiscard={() => {}}
      />
    ));
    const diff = screen.getByTestId("note-proposal-diff");
    const range = document.createRange();
    range.selectNodeContents(diff);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    const copied = new Map<string, string>();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.assign(event, {
      clipboardData: { setData: (type: string, data: string) => copied.set(type, data) },
    });
    diff.dispatchEvent(event);
    expect(copied.get("text/plain")).toContain("\u200B");
    expect(copied.get("text/plain")).not.toContain("unchanged text left out");
    expect([...copied.keys()]).toEqual(["text/plain"]);
  });
});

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
