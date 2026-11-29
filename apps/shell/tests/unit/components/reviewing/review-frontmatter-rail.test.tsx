/**
 * The review frontmatter rail: opened through the shell's right drawer, edited
 * as plain YAML, and committed with the accept.
 */

import { MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { createGenerator } from "unocss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import unoConfig from "../../../../uno.config";
import { seed } from "../../../support/fake-transport";
import { store } from "../../../support/fake-transport/store";
import { memoryHistoryAt } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi, layoutParent, renderWithUi } from "../../../support/workspace-ui";

function PanelAtParam(): JSX.Element {
  const params = useParams<{ id: string }>();
  return <ReviewEditorPanel proposalId={params.id} />;
}

function renderAtInShell(proposalId: string) {
  const ui = createWorkspaceUi();
  const history = memoryHistoryAt(`/reviewing/edit/${proposalId}`);
  const utils = renderWithUi(ui, () => (
    <MemoryRouter history={history}>
      <Route
        path="/reviewing"
        component={(): JSX.Element => <div data-testid="queue-sentinel">QUEUE</div>}
      />
      <Route path="/reviewing/edit/:id" component={PanelAtParam} />
    </MemoryRouter>
  ));
  return { ui, ...utils };
}

type CssRule = { selector: string; props: string[]; specificity: number };

/**
 * Flat rules from generated UnoCSS. Its utility selectors are one class plus
 * attribute and pseudo-class parts, so specificity is a plain count of those.
 */
function cssRules(css: string): CssRule[] {
  return [...css.matchAll(/([^{}\n]+)\{([^{}]*)\}/g)].map(([, selector = "", body = ""]) => {
    const bare = selector.replace(/\\./g, "_").replace(/\[[^\]]*\]/g, "[]");
    const specificity =
      (bare.match(/\./g)?.length ?? 0) +
      (bare.match(/\[\]/g)?.length ?? 0) +
      (bare.match(/(^|[^:]):(?!:)/g)?.length ?? 0);
    const props = body
      .split(";")
      .map((decl) => decl.split(":")[0]?.trim() ?? "")
      .filter(Boolean);
    return { selector: selector.trim(), props, specificity };
  });
}

/** Seed a new-note proposal carrying frontmatter of its own. */
function seedProposal() {
  store.proposals.set("prop-fm", {
    proposal_id: "prop-fm",
    target_note_id: null,
    pairing_id: "pair-001",
    body: "Proposed note with frontmatter",
    status: "pending",
    created_at: new Date().toISOString(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    auto_accepted: false,
    path: "inbox/proposed",
    frontmatter: { date: "2026-09-05T23:30:18.021Z" },
  });
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  seed();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("ReviewEditorPanel frontmatter rail", () => {
  it("shows the proposed frontmatter as YAML and closes through the toolbar toggle", async () => {
    await unlockForTest();
    seedProposal();
    const { ui } = renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const area = (await screen.findByTestId("review-frontmatter-yaml")) as HTMLTextAreaElement;
    // Whatever the agent wrote is visible as written, not sanitised away.
    expect(area.value).toContain("2026-09-05T23:30:18.021Z");

    // The rail has no close control of its own; the toggle that opened it closes it.
    expect(screen.queryByRole("button", { name: /collapse/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await waitFor(() => expect(ui.infoOpen()).toBe(false));
    expect(screen.queryByTestId("review-frontmatter-yaml")).not.toBeInTheDocument();
  });

  it("lays the rail out in the column itself, so the rail fills it", async () => {
    await unlockForTest();
    seedProposal();
    const { drawerMount } = renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const pane = await screen.findByTestId("right-pane");
    expect(drawerMount.contains(pane)).toBe(true);
    expect(layoutParent(pane)).toBe(drawerMount);
  });

  it("accepts the reviewer's edited frontmatter", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const area = (await screen.findByTestId("review-frontmatter-yaml")) as HTMLTextAreaElement;
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "date: 2026-09-06\nstatus: draft\n" } });
    fireEvent.blur(area);

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => n.path === "inbox/proposed");
    expect(created?.frontmatter).toEqual({ date: "2026-09-06", status: "draft" });
  });

  it("labels the rail toggle Frontmatter, not Edit, since it only toggles the pane", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    const toggle = screen.getByTestId("edit-frontmatter");
    expect(toggle).toHaveAccessibleName("Frontmatter");
    expect(toggle).toHaveAttribute("title", expect.stringMatching(/^Show frontmatter \(/));
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    await screen.findByTestId("review-frontmatter-yaml");
    expect(toggle).toHaveAttribute("title", expect.stringMatching(/^Hide frontmatter \(/));
  });

  it("keeps the name Frontmatter when a narrow screen shows only its icon", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    const toggle = screen.getByTestId("edit-frontmatter");
    expect(toggle.querySelector('[aria-hidden="true"][class*="i-iconoir-"]')).not.toBeNull();
    // jsdom applies no media queries, so hide the word the way shell.css does
    // below 768px.
    const word = toggle.querySelector<HTMLElement>(".review-fm-toggle__word");
    expect(word).toHaveTextContent("Frontmatter");
    if (word) word.style.display = "none";
    expect(toggle).toHaveAccessibleName("Frontmatter");
  });

  it("looks pressed while the pane is open, like the toolbar's other toggles", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    const toggle = screen.getByTestId("edit-frontmatter");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    await screen.findByTestId("review-frontmatter-yaml");
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    // jsdom computes no UnoCSS, so ask the real generator what the toggle's
    // classes do once it is pressed: the same fill and ink the Changes and
    // Result toggles take, from theme tokens, so both themes get it.
    const { css } = await createGenerator(unoConfig).then((uno) =>
      uno.generate(toggle.className, { preflights: false }),
    );
    const pressedRules = css
      .split("\n")
      .filter((line) => /\[aria-pressed=["']?true["']?\]\s*\{/.test(line));
    expect(pressedRules.join("\n")).toContain("var(--color-accent-soft)");
    expect(pressedRules.join("\n")).toContain("var(--accent-ink)");
    // A phone keeps :hover on a tapped button, so the ghost button's hover
    // look must not cover the pressed one.
    const pressedHover = pressedRules.filter((line) => line.includes(":hover["));
    expect(pressedHover.join("\n")).toContain("var(--color-accent-soft)");
    expect(pressedHover.join("\n")).toContain("var(--accent-ink)");

    // The rules also have to win. The toggle carries the ghost Button's own
    // fill and ink (bg-transparent, hover:bg-surface and so on), so in each
    // pressed state the strongest rule for each property must be a pressed
    // one, and strictly stronger so no rule order can tip it.
    const rules = cssRules(css);
    for (const hovered of [false, true]) {
      for (const prop of ["background-color", "color"]) {
        const matching = rules.filter(
          (r) => r.props.includes(prop) && (hovered || !r.selector.includes(":hover")),
        );
        const pressed = matching.filter((r) => r.selector.includes("[aria-pressed"));
        const others = matching.filter((r) => !r.selector.includes("[aria-pressed"));
        const best = (rs: CssRule[]) => Math.max(-1, ...rs.map((r) => r.specificity));
        expect(best(pressed), `${prop}, hovered=${hovered}`).toBeGreaterThan(best(others));
      }
    }
  });

  it("an edit proposal has no rail of its own", async () => {
    await unlockForTest();
    renderAtInShell("prop-001");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.queryByTestId("edit-frontmatter")).not.toBeInTheDocument();
  });
});
