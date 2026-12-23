/**
 * Open-note tabs: opening a note adds a tab, the cross closes it and moves to
 * a neighbour, and the strip is a nav of links with the open note marked.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoteTabs } from "@/components/chrome/NoteTabs";
import { NoteTabsView } from "@/components/chrome/NoteTabsView";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { WORKSPACE_HOME } from "@/lib/routes";
import { sessionStore } from "@/lib/session";
import { applyOpenTabs, getLastNote, getOpenTabs } from "@/lib/theme";
import { seed } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function renderAt(path: string) {
  return renderRouted(NoteTabs, path).history;
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  await unlockForTest();
  // Tabs are the open account's, so they can be written only once unlocked.
  applyOpenTabs([]);
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("NoteTabs", () => {
  it("opens a tab for the note on screen, marks it current, and keeps it as the note to return to", async () => {
    renderAt("/notes/note-001");
    const nav = await screen.findByRole("navigation", { name: "Open notes" });
    const link = await waitFor(() => {
      const current = nav.querySelector('a[aria-current="page"]');
      expect(current).toBeTruthy();
      return current as HTMLAnchorElement;
    });
    expect(link.getAttribute("href")).toBe("/notes/note-001");
    expect(getOpenTabs()).toEqual(["note-001"]);
    // Where the next sign-in on this device lands.
    expect(getLastNote()).toBe("note-001");
  });

  it("closing the open tab moves to its neighbour", async () => {
    applyOpenTabs(["note-001", "note-002"]);
    const history = renderAt("/notes/note-001");
    await screen.findByRole("navigation", { name: "Open notes" });
    const closers = await screen.findAllByRole("button", { name: /^Close / });
    fireEvent.click(closers[0] as HTMLElement);
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
    expect(getOpenTabs()).toEqual(["note-002"]);
  });

  it("closing the focused tab moves focus to the tab that takes its place", async () => {
    applyOpenTabs(["note-001", "note-002"]);
    renderAt("/notes/note-001");
    const closers = await screen.findAllByRole("button", { name: /^Close / });
    const closer = closers[0] as HTMLElement;
    closer.focus();
    fireEvent.click(closer);
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("href")).toBe("/notes/note-002"),
    );
  });

  it("closing the last tab goes home", async () => {
    const history = renderAt("/notes/note-001");
    const closer = await screen.findByRole("button", { name: /^Close / });
    fireEvent.click(closer);
    await waitFor(() => expect(history.get()).toBe(WORKSPACE_HOME));
    expect(screen.queryByRole("navigation", { name: "Open notes" })).toBeNull();
  });

  it("drops a tab whose note no longer exists", async () => {
    applyOpenTabs(["note-001", "note-gone"]);
    renderAt("/notes/note-001");
    await waitFor(() => expect(getOpenTabs()).toEqual(["note-001"]));
  });
});

describe("NoteTabsView", () => {
  /**
   * The browser can drop a sideways strip's scroll when the theme changes,
   * with no resize and no scroll event: the showing tab is brought back.
   * jsdom has no layout, so the strip and the tab are given their boxes.
   */
  it("brings the showing tab back into sight when the theme changes", async () => {
    render(() => (
      <NoteTabsView ids={["a", "b"]} activeId="b" label={(id) => id} onClose={() => undefined} />
    ));
    const strip = await screen.findByRole("navigation", { name: "Open notes" });
    const tab = screen.getByRole("button", { name: "b" }).closest(".note-tab") as HTMLElement;
    const box = (left: number, right: number) => () => ({ left, right }) as DOMRect;
    strip.getBoundingClientRect = box(0, 100);
    tab.getBoundingClientRect = box(200, 260);
    strip.scrollLeft = 0;
    const root = document.documentElement;
    const was = root.dataset.theme;
    root.dataset.theme = was === "superstow-light" ? "superstow-dark" : "superstow-light";
    try {
      await waitFor(() => expect(strip.scrollLeft).toBeGreaterThan(0));
    } finally {
      if (was === undefined) delete root.dataset.theme;
      else root.dataset.theme = was;
    }
  });
});

describe("NoteTabs keys", () => {
  const press = (code: string, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(document, { code, altKey: true, ...init });

  it("Alt+] and Alt+[ step through the tabs, wrapping", async () => {
    applyOpenTabs(["note-001", "note-002"]);
    const history = renderAt("/notes/note-001");
    await screen.findByRole("navigation", { name: "Open notes" });
    press("BracketRight");
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
    press("BracketRight");
    await waitFor(() => expect(history.get()).toBe("/notes/note-001"));
    press("BracketLeft");
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
  });

  it("Alt+W closes the tab showing", async () => {
    applyOpenTabs(["note-001", "note-002"]);
    const history = renderAt("/notes/note-001");
    await screen.findByRole("navigation", { name: "Open notes" });
    press("KeyW");
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
    expect(getOpenTabs()).toEqual(["note-002"]);
  });

  /**
   * Clicking a dialog's plain text moves focus to `body`, so a key there did
   * not come from inside the dialog, yet the dialog still owns the keyboard.
   */
  it("leaves the keys alone while a dialog is open, even with focus on body", async () => {
    applyOpenTabs(["note-001", "note-002"]);
    const history = renderAt("/notes/note-001");
    await screen.findByRole("navigation", { name: "Open notes" });
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    try {
      fireEvent.keyDown(document.body, { code: "KeyW", altKey: true });
      fireEvent.keyDown(document.body, { code: "BracketRight", altKey: true });
      fireEvent.keyDown(document.body, { code: "BracketLeft", altKey: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(history.get()).toBe("/notes/note-001");
      expect(getOpenTabs()).toEqual(["note-001", "note-002"]);
    } finally {
      dialog.remove();
    }
  });

  it("leaves the keys alone with another modifier held", async () => {
    applyOpenTabs(["note-001", "note-002"]);
    const history = renderAt("/notes/note-001");
    await screen.findByRole("navigation", { name: "Open notes" });
    press("BracketRight", { ctrlKey: true });
    press("KeyW", { shiftKey: true });
    expect(history.get()).toBe("/notes/note-001");
    expect(getOpenTabs()).toEqual(["note-001", "note-002"]);
  });
});
