/**
 * The right drawer's frame: a label, an optional info toggletip beside it,
 * and the pane's content. The top bar's toggle opens and closes the drawer,
 * so the pane has no close control of its own.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { RightPane } from "@/components/primitives/RightPane";
import { createWorkspaceUi, renderWithUi } from "../../../support/workspace-ui";

function renderPane() {
  return render(() => (
    <div>
      <RightPane label="Frontmatter" info={<p>What frontmatter is.</p>}>
        <textarea data-testid="pane-field" />
      </RightPane>
      <button type="button" data-testid="outside">
        elsewhere
      </button>
    </div>
  ));
}

const infoButton = () => screen.getByRole("button", { name: "About frontmatter" });

describe("RightPane", () => {
  it("has no collapse control of its own", () => {
    renderPane();
    expect(screen.queryByRole("button", { name: /collapse/i })).not.toBeInTheDocument();
    // The info toggle is the only button in the header.
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "About frontmatter",
      null,
    ]);
  });

  it("has no info toggle when no info is given", () => {
    render(() => <RightPane label="Frontmatter">body</RightPane>);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("opens the explanation on click and wires it to the button", () => {
    renderPane();
    const btn = infoButton();
    expect(btn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("What frontmatter is.")).not.toBeInTheDocument();

    fireEvent.click(btn);

    expect(btn).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByRole("note", { name: "About frontmatter" });
    expect(panel).toHaveTextContent("What frontmatter is.");
    expect(btn.getAttribute("aria-controls")).toBe(panel.id);
  });

  it("closes again on a second click", () => {
    renderPane();
    fireEvent.click(infoButton());
    fireEvent.click(infoButton());
    expect(infoButton()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("closes on Escape without letting the key reach the drawer", () => {
    renderPane();
    fireEvent.click(infoButton());
    let reachedDocument = false;
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") reachedDocument = true;
    };
    document.addEventListener("keydown", onDocKey);
    try {
      infoButton().focus();
      fireEvent.keyDown(infoButton(), { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", onDocKey);
    }
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(infoButton()).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(infoButton());
    // The shell closes a narrow-screen drawer on Escape; the tip goes first.
    expect(reachedDocument).toBe(false);
  });

  it("closes on Escape when focus is outside it, and only the tip closes", () => {
    renderPane();
    fireEvent.click(infoButton());
    // A click on the explanation's own text leaves focus on the page body.
    infoButton().blur();
    expect(document.activeElement).toBe(document.body);
    let reachedDocument = false;
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") reachedDocument = true;
    };
    document.addEventListener("keydown", onDocKey);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", onDocKey);
    }
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(infoButton()).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(infoButton());
    // A narrow screen's drawer stays open: the shell never sees this Escape.
    expect(reachedDocument).toBe(false);
  });

  it("lets Escape through once the tip is closed", () => {
    renderPane();
    let reachedDocument = false;
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") reachedDocument = true;
    };
    document.addEventListener("keydown", onDocKey);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
    } finally {
      document.removeEventListener("keydown", onDocKey);
    }
    expect(reachedDocument).toBe(true);
  });

  it("closes the tip when the drawer closes", () => {
    const ui = createWorkspaceUi();
    ui.setInfoOpen(true);
    renderWithUi(ui, () => (
      <RightPane label="Frontmatter" info={<p>What frontmatter is.</p>}>
        body
      </RightPane>
    ));
    fireEvent.click(infoButton());
    expect(screen.getByRole("note")).toBeInTheDocument();

    ui.setInfoOpen(false);
    expect(screen.queryByRole("note")).not.toBeInTheDocument();

    // Reopened, the drawer shows its fields, not a tip left over from before.
    ui.setInfoOpen(true);
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(infoButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on a press outside it", () => {
    renderPane();
    fireEvent.click(infoButton());
    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("closes when keyboard focus moves past it into the pane", () => {
    renderPane();
    infoButton().focus();
    fireEvent.click(infoButton());
    expect(screen.getByRole("note")).toBeInTheDocument();

    // Tab from the button lands in the first field, which the tip would cover.
    fireEvent.focusOut(infoButton(), { relatedTarget: screen.getByTestId("pane-field") });

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(infoButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("stays open when focus goes nowhere, as on a click on the explanation text", () => {
    renderPane();
    infoButton().focus();
    fireEvent.click(infoButton());
    fireEvent.focusOut(infoButton(), { relatedTarget: null });
    expect(screen.getByRole("note")).toBeInTheDocument();
  });

  it("stays open on a press inside the explanation", () => {
    renderPane();
    fireEvent.click(infoButton());
    fireEvent.pointerDown(screen.getByText("What frontmatter is."));
    expect(screen.getByRole("note")).toBeInTheDocument();
  });
});
