/**
 * The WorkspaceShell lock guard: an authed surface reached without an
 * in-memory content key (the locked state) routes to /unlock; with a key it
 * renders the workspace normally.
 */

import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(() => {
  (globalThis as { window?: object }).window ??= {};
  lockForTest();
});

afterEach(() => lockForTest());

describe("WorkspaceShell lock guard", () => {
  it("redirects to /unlock (preserving the return path) when there is no content key", async () => {
    const { history } = renderRouted(
      () => (
        <WorkspaceShell>
          <div>WORKSPACE CONTENT</div>
        </WorkspaceShell>
      ),
      "/welcome",
    );
    await waitFor(() => expect(history.get()).toContain("/unlock"));
    expect(history.get()).toContain("return=");
    expect(screen.queryByText("WORKSPACE CONTENT")).toBeNull();
  });

  it("renders the workspace when unlocked", async () => {
    await unlockForTest();
    const { history } = renderRouted(
      () => (
        <WorkspaceShell>
          <div>WORKSPACE CONTENT</div>
        </WorkspaceShell>
      ),
      "/welcome",
    );
    expect(screen.getByText("WORKSPACE CONTENT")).toBeInTheDocument();
    expect(history.get()).toBe("/welcome");
  });
});

describe("WorkspaceShell on a narrow screen", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A window whose width the test sets, telling the shell as it changes. */
  function resizableWindow(start = 1200) {
    let width = start;
    const listeners = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        const max = /max-width:\s*(\d+)px/.exec(query)?.[1];
        return max !== undefined && width <= Number(max);
      },
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    }));
    return (to: "narrow" | "wide" | number) => {
      width = to === "narrow" ? 600 : to === "wide" ? 1200 : to;
      for (const fn of [...listeners]) fn();
    };
  }

  it.each([
    { stored: undefined, resized: false, open: true },
    { stored: true, resized: false, open: false },
    { stored: false, resized: true, open: true },
    { stored: undefined, resized: true, open: true },
    { stored: true, resized: true, open: false },
  ])("on a wide screen the explorer is open unless the person closed it (closed: $stored, narrow and back: $resized)", async ({
    stored,
    resized,
    open,
  }) => {
    const resize = resizableWindow();
    localStorage.setItem(
      "mv-ui",
      JSON.stringify(stored === undefined ? {} : { sidebarCollapsed: stored }),
    );
    await unlockForTest();
    const { container } = renderRouted(
      () => (
        <WorkspaceShell sidebar={<button type="button">EXPLORER</button>}>
          <div>WORKSPACE CONTENT</div>
        </WorkspaceShell>
      ),
      "/welcome",
    );
    const frame = container.querySelector(".app-frame") as HTMLElement;
    if (resized) {
      resize("narrow");
      await waitFor(() => expect(frame.dataset.explorer).toBe("closed"));
      resize("wide");
    }
    await waitFor(() => expect(frame.dataset.explorer).toBe(open ? "open" : "closed"));
  });

  /** Says it has frontmatter, so the properties column has something to show. */
  function HasFrontmatter() {
    useWorkspaceUi()?.setHasFrontmatter(true);
    return <div>WORKSPACE CONTENT</div>;
  }

  // Between a phone and a wide screen both columns leave the note too narrow
  // to write in: one shows at a time, the one opened last, and the other is
  // closed without changing what a wide screen goes back to.
  it("at a middle width shows one column at a time, and a wide screen gets both back", async () => {
    const resize = resizableWindow(800);
    localStorage.setItem("mv-ui", JSON.stringify({ infoPanelOpen: true }));
    await unlockForTest();
    const { container } = renderRouted(
      () => (
        <WorkspaceShell sidebar={<button type="button">EXPLORER</button>}>
          <HasFrontmatter />
        </WorkspaceShell>
      ),
      "/welcome",
    );
    const frame = container.querySelector(".app-frame") as HTMLElement;
    const shown = () => [frame.dataset.explorer, frame.dataset.frontmatter];
    await waitFor(() => expect(shown()).toEqual(["open", "closed"]));

    fireEvent.click(screen.getByRole("button", { name: "Show properties" }));
    await waitFor(() => expect(shown()).toEqual(["closed", "open"]));
    fireEvent.click(screen.getByRole("button", { name: "Show explorer" }));
    await waitFor(() => expect(shown()).toEqual(["open", "closed"]));

    resize("wide");
    await waitFor(() => expect(shown()).toEqual(["open", "open"]));
    resize(800);
    await waitFor(() => expect(shown()).toEqual(["open", "closed"]));
  });

  it("opens the explorer over the page, closes it on Escape, and remembers nothing", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    localStorage.removeItem("mv-ui");
    await unlockForTest();
    const { container } = renderRouted(
      () => (
        <WorkspaceShell sidebar={<button type="button">EXPLORER</button>}>
          <div>WORKSPACE CONTENT</div>
        </WorkspaceShell>
      ),
      "/welcome",
    );
    const drawer = container.querySelector("#app-explorer") as HTMLElement;
    expect(drawer.hasAttribute("data-open")).toBe(false);

    const [toggle] = screen.getAllByRole("button", { name: "Show explorer" });
    fireEvent.click(toggle as HTMLElement);
    await waitFor(() => expect(drawer.hasAttribute("data-open")).toBe(true));
    expect(container.querySelector(".app-scrim")).not.toBeNull();
    // The page behind is out of reach, and focus moves into the drawer.
    // jsdom does not reflect `inert` to an attribute; read the property.
    const page = screen.getByText("WORKSPACE CONTENT").parentElement as HTMLElement & {
      inert?: boolean;
    };
    expect(page.inert || page.hasAttribute("inert")).toBe(true);
    await waitFor(() => expect(document.activeElement?.textContent).toBe("EXPLORER"));

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(drawer.hasAttribute("data-open")).toBe(false));
    // Focus returns to the toggle that opened it.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Show explorer"),
    );
    // A phone's passing overlay does not overwrite the wide-screen preference.
    expect(localStorage.getItem("mv-ui") ?? "").not.toContain("sidebarCollapsed");
  });
});

/**
 * Clicking a dialog's plain text moves focus to `body`, so a key there did not
 * come from inside the dialog, yet the dialog still owns the keyboard. The
 * shell's own keys must not act behind it.
 */
describe("WorkspaceShell keys behind an open dialog", () => {
  let dialog: HTMLElement | null = null;
  const openDialog = () => {
    dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
  };
  const press = (init: KeyboardEventInit) => fireEvent.keyDown(document.body, init);
  const settle = () => new Promise((r) => setTimeout(r, 20));

  afterEach(() => {
    dialog?.remove();
    dialog = null;
    vi.unstubAllGlobals();
  });

  /** Says it has frontmatter, so Mod+Shift+\ has a column to show. */
  function HasFrontmatter() {
    useWorkspaceUi()?.setHasFrontmatter(true);
    return <div>WORKSPACE CONTENT</div>;
  }

  async function renderShell() {
    localStorage.removeItem("mv-ui");
    await unlockForTest();
    const { container } = renderRouted(
      () => (
        <WorkspaceShell sidebar={<button type="button">EXPLORER</button>}>
          <HasFrontmatter />
        </WorkspaceShell>
      ),
      "/welcome",
    );
    return container.querySelector(".app-frame") as HTMLElement;
  }

  it("leaves the columns alone on Mod+\\ and Mod+Shift+\\", async () => {
    const frame = await renderShell();
    await settle();
    const explorer = frame.dataset.explorer;
    openDialog();
    press({ key: "\\", ctrlKey: true });
    press({ key: "\\", ctrlKey: true, shiftKey: true });
    await settle();
    expect(frame.dataset.explorer).toBe(explorer);
    expect(frame.dataset.frontmatter).toBe("closed");
  });

  it("does not open the palette on Mod+K", async () => {
    await renderShell();
    openDialog();
    press({ key: "k", ctrlKey: true });
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("still closes the palette on Mod+K when the palette is the dialog", async () => {
    await renderShell();
    press({ key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    (document.activeElement as HTMLElement | null)?.blur();
    press({ key: "k", ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("leaves an open drawer open on Escape", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width"),
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const frame = await renderShell();
    fireEvent.click(screen.getAllByRole("button", { name: "Show explorer" })[0] as HTMLElement);
    await waitFor(() => expect(frame.dataset.explorer).toBe("open"));
    openDialog();
    press({ key: "Escape" });
    await settle();
    expect(frame.dataset.explorer).toBe("open");
  });
});
