/**
 * The landing page's demo: a working copy of the workspace over sample
 * notes. Its tree, marks and tabs come from the app's own code, and nothing
 * it does reaches a server.
 */

import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { createRoot } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppDemo } from "@/components/site/demo/AppDemo";
import type { DemoScene } from "@/components/site/demo/demo-data";
import { type DemoProposal, SCENES } from "@/components/site/demo/demo-data";
import { createDemoVault, type DemoVault } from "@/components/site/demo/demo-store";

// The demo must never reach the server, the stores or the crypto. If anything
// it renders imports these, the import itself fails the test file.
vi.mock("@/lib/transport", () => {
  throw new Error("the demo imported the transport");
});
vi.mock("@/lib/notes/store", () => {
  throw new Error("the demo imported the notes store");
});
vi.mock("@/lib/folders/settings-store", () => {
  throw new Error("the demo imported the folder settings store");
});

const PROPOSAL = SCENES.proposed.proposal as DemoProposal;

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
  vi.unstubAllGlobals();
});

/** A vault for a rendered demo, disposed after the test. */
function vaultAt(scene: DemoScene): DemoVault {
  return createRoot((dispose) => {
    disposers.push(dispose);
    return createDemoVault(scene);
  });
}

/** Make the window report a phone-width screen. */
function asPhone() {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

function withVault<T>(fn: (v: ReturnType<typeof createDemoVault>) => T): T {
  return createRoot((dispose) => {
    try {
      return fn(createDemoVault());
    } finally {
      dispose();
    }
  });
}

const row = (name: string) =>
  screen
    .getAllByRole("button")
    .find((b) => b.classList.contains("tree-row") && b.textContent?.includes(name)) as HTMLElement;

describe("demo vault", () => {
  it("starts on a private note, with nothing marked", () => {
    withVault((v) => {
      expect(v.active()).toBe("board-prep");
      expect(v.markFor("board", "folder")).toBeNull();
    });
  });

  it("sharing a folder marks it set here and its notes inherited", () => {
    withVault((v) => {
      v.setAccess("finance", "folder", "shared");
      expect(v.markFor("finance", "folder")).toMatchObject({ level: "shared", inherited: false });
      expect(v.markFor("finance/Monthly close", "file")).toMatchObject({
        level: "shared",
        inherited: true,
        where: "from finance",
      });
      v.setAccess("finance", "folder", null);
      expect(v.markFor("finance", "folder")).toBeNull();
    });
  });

  it("accepting the proposal rewrites the paragraph and clears the count", () => {
    withVault((v) => {
      v.goTo("proposed");
      expect(v.pending()).toBe(1);
      v.acceptProposal();
      expect(v.pending()).toBe(0);
      const block = v.noteById(PROPOSAL.noteId)?.body[PROPOSAL.block];
      expect(block).toEqual({ kind: "p", text: PROPOSAL.after });
    });
  });

  it("each scene sets the whole picture, so steps can come in any order", () => {
    withVault((v) => {
      v.goTo("trusted");
      expect(v.noteById("benchmark")).not.toBeNull();
      expect(v.markFor("scratch", "folder")?.level).toBe("trusted");
      v.goTo("private");
      expect(v.noteById("benchmark")).toBeNull();
      expect(v.rules()).toEqual([]);
      expect(v.proposal()).toBeNull();
    });
  });

  it("asking again for the scene showing keeps what the person did since", () => {
    withVault((v) => {
      v.goTo("shared");
      v.setAccess("planning", "folder", "trusted");
      v.goTo("shared");
      expect(v.markFor("planning", "folder")?.level).toBe("trusted");
      v.goTo("private");
      expect(v.markFor("planning", "folder")).toBeNull();
    });
  });

  it("discarding the proposal leaves the note as it was", () => {
    withVault((v) => {
      v.goTo("proposed");
      const before = v.proposalBefore(PROPOSAL);
      v.discardProposal();
      expect(v.pending()).toBe(0);
      expect(v.proposalBefore(PROPOSAL)).toBe(before);
    });
  });

  it("closing the showing tab moves to its neighbour", () => {
    withVault((v) => {
      v.goTo("shared");
      v.closeNoteTab("interviews");
      expect(v.tabs()).toEqual(["q1-bets"]);
      expect(v.active()).toBe("q1-bets");
    });
  });
});

describe("AppDemo", () => {
  it("opens folders and notes, and a note opens a tab", () => {
    render(() => <AppDemo />);
    fireEvent.click(row("finance"));
    fireEvent.click(row("Monthly close"));
    const tabs = screen.getByRole("navigation", { name: "Open notes" });
    expect(within(tabs).getByRole("button", { name: "Monthly close" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("changes a folder's agent access from its menu, by keyboard", async () => {
    render(() => <AppDemo />);
    fireEvent.keyDown(row("board"), { key: "F10", shiftKey: true });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Shared/ }));
    expect(row("board").querySelector("svg")).toHaveAttribute("data-access-mark", "shared");
  });

  it("shows the agent's proposal and accepts it", () => {
    const vault = vaultAt("proposed");
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByRole("button", { name: /1 to review/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
    expect(screen.getByText(PROPOSAL.after)).toBeInTheDocument();
  });

  it("the trusted scene opens the agent's note and says where it came from", () => {
    const vault = vaultAt("trusted");
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByTestId("note-origin")).toHaveTextContent(/from Claude Code/);
    expect(screen.getByTestId("note-access")).toHaveTextContent("Trusted · from scratch");
  });

  it("a note made in Superstow says so, as every note has an origin", () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    if (!vault.frontmatterOpen()) vault.toggleFrontmatter();
    expect(screen.getByTestId("note-origin")).toHaveTextContent("Superstow");
  });

  it("closes a tab from its cross", () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    fireEvent.click(screen.getByRole("button", { name: "Close Onboarding interviews" }));
    expect(vault.tabs()).toEqual(["q1-bets"]);
    expect(screen.getByText("Guided import")).toBeInTheDocument();
  });

  it("opens a note row's menu with the menu key and returns focus to the row", async () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    const note = row("Churn survey");
    note.focus();
    fireEvent.keyDown(note, { key: "ContextMenu" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Private/ }));
    expect(vault.markFor("discovery/Churn survey", "file")?.level).toBe("private");
    expect(document.activeElement).toBe(row("Churn survey"));
  });

  it("each step is a different person's vault, and the demo says whose", () => {
    const owners = new Set(Object.values(SCENES).map((s) => s.owner));
    expect(owners.size).toBe(Object.keys(SCENES).length);
    const vault = vaultAt("proposed");
    render(() => <AppDemo vault={vault} />);
    expect(
      screen.getByRole("region", { name: /A research scientist's vault/ }),
    ).toBeInTheDocument();
  });

  it("every scene's tabs and proposal point at notes in its own vault", () => {
    for (const s of Object.values(SCENES)) {
      const ids = new Set(s.notes.map((n) => n.id));
      expect(s.tabs.every((t) => ids.has(t))).toBe(true);
      expect(ids.has(s.active)).toBe(true);
      if (s.proposal) {
        const block = s.notes.find((n) => n.id === s.proposal?.noteId)?.body[s.proposal.block];
        expect(block?.kind).toBe("p");
      }
      for (const n of s.notes) expect(s.folders).toContain(n.path.split("/")[0]);
    }
  });

  it("is one labelled region, with no banner or complementary landmark of its own", () => {
    render(() => <AppDemo />);
    expect(screen.getByRole("region", { name: /Superstow demo/ })).toBeInTheDocument();
    expect(screen.queryByRole("banner")).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});

describe("AppDemo on a phone", () => {
  it("starts with the drawers closed and the page usable", () => {
    asPhone();
    const vault = vaultAt("trusted");
    render(() => <AppDemo vault={vault} />);
    expect(vault.explorerOpen()).toBe(false);
    expect(vault.frontmatterOpen()).toBe(false);
    expect(screen.getByTestId("app-demo").querySelector(".app-main")).not.toHaveAttribute("inert");
  });

  it("a new scene closes an open drawer; the same scene again leaves it alone", () => {
    asPhone();
    const vault = vaultAt("private");
    render(() => <AppDemo vault={vault} />);
    vault.toggleExplorer();
    vault.goTo("private");
    expect(vault.explorerOpen()).toBe(true);
    vault.goTo("shared");
    expect(vault.explorerOpen()).toBe(false);
  });

  it("opening a note from the explorer drawer closes it", () => {
    asPhone();
    const vault = vaultAt("private");
    render(() => <AppDemo vault={vault} />);
    vault.toggleExplorer();
    fireEvent.click(row("Comp bands 2027"));
    expect(vault.explorerOpen()).toBe(false);
    expect(vault.active()).toBe("comp-bands");
  });
});
