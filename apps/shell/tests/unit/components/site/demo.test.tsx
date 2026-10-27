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
import { DEMO_PROPOSAL } from "@/components/site/demo/demo-data";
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
      expect(v.active()).toBe("friday");
      expect(v.markFor("journal", "folder")).toBeNull();
    });
  });

  it("sharing a folder marks it set here and its notes inherited", () => {
    withVault((v) => {
      v.setAccess("research", "folder", "shared");
      expect(v.markFor("research", "folder")).toMatchObject({ level: "shared", inherited: false });
      expect(v.markFor("research/SQLite WAL", "file")).toMatchObject({
        level: "shared",
        inherited: true,
        where: "from research",
      });
      v.setAccess("research", "folder", null);
      expect(v.markFor("research", "folder")).toBeNull();
    });
  });

  it("accepting the proposal rewrites the paragraph and clears the count", () => {
    withVault((v) => {
      v.goTo("proposed");
      expect(v.pending()).toBe(1);
      v.acceptProposal();
      expect(v.pending()).toBe(0);
      const block = v.noteById(DEMO_PROPOSAL.noteId)?.body[DEMO_PROPOSAL.block];
      expect(block).toEqual({ kind: "p", text: DEMO_PROPOSAL.after });
    });
  });

  it("each scene sets the whole picture, so steps can come in any order", () => {
    withVault((v) => {
      v.goTo("trusted");
      expect(v.noteById("ingest-findings")).not.toBeNull();
      expect(v.markFor("scratch", "folder")?.level).toBe("trusted");
      v.goTo("private");
      expect(v.noteById("ingest-findings")).toBeNull();
      expect(v.rules()).toEqual([]);
      expect(v.proposal()).toBeNull();
    });
  });

  it("asking again for the scene showing keeps what the person did since", () => {
    withVault((v) => {
      v.goTo("shared");
      v.setAccess("journal", "folder", "trusted");
      v.goTo("shared");
      expect(v.markFor("journal", "folder")?.level).toBe("trusted");
      v.goTo("private");
      expect(v.markFor("journal", "folder")).toBeNull();
    });
  });

  it("discarding the proposal leaves the note as it was", () => {
    withVault((v) => {
      v.goTo("proposed");
      const before = v.proposalBefore(DEMO_PROPOSAL);
      v.discardProposal();
      expect(v.pending()).toBe(0);
      expect(v.proposalBefore(DEMO_PROPOSAL)).toBe(before);
    });
  });

  it("closing the showing tab moves to its neighbour", () => {
    withVault((v) => {
      v.goTo("shared");
      v.closeNoteTab("sqlite-wal");
      expect(v.tabs()).toEqual(["friday"]);
      expect(v.active()).toBe("friday");
    });
  });
});

describe("AppDemo", () => {
  it("opens folders and notes, and a note opens a tab", () => {
    render(() => <AppDemo />);
    fireEvent.click(row("research"));
    fireEvent.click(row("SQLite WAL"));
    const tabs = screen.getByRole("navigation", { name: "Open notes" });
    expect(within(tabs).getByRole("button", { name: "SQLite WAL" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("changes a folder's agent access from its menu, by keyboard", async () => {
    render(() => <AppDemo />);
    fireEvent.keyDown(row("research"), { key: "F10", shiftKey: true });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Shared/ }));
    expect(row("research").querySelector("svg")).toHaveAttribute("data-access-mark", "shared");
  });

  it("shows the agent's proposal and accepts it", () => {
    const vault = vaultAt("proposed");
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByRole("button", { name: /1 to review/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
    expect(screen.getByText(DEMO_PROPOSAL.after)).toBeInTheDocument();
  });

  it("the trusted scene opens the agent's note and says where it came from", () => {
    const vault = vaultAt("trusted");
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByTestId("note-origin")).toHaveTextContent(/from Claude Code/);
    expect(screen.getByTestId("note-access")).toHaveTextContent("Trusted · from scratch");
  });

  it("closes a tab from its cross", () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    fireEvent.click(screen.getByRole("button", { name: "Close SQLite WAL" }));
    expect(vault.tabs()).toEqual(["friday"]);
    expect(screen.getByText("Talked to Priya", { exact: false })).toBeInTheDocument();
  });

  it("opens a note row's menu with the menu key and returns focus to the row", async () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    const note = row("Postgres vacuum");
    note.focus();
    fireEvent.keyDown(note, { key: "ContextMenu" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Private/ }));
    expect(vault.markFor("research/Postgres vacuum", "file")?.level).toBe("private");
    expect(document.activeElement).toBe(row("Postgres vacuum"));
  });

  it("is one labelled region, with no banner or complementary landmark of its own", () => {
    render(() => <AppDemo />);
    expect(screen.getByRole("region", { name: /Remstow demo/ })).toBeInTheDocument();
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
    fireEvent.click(row("Reading list"));
    expect(vault.explorerOpen()).toBe(false);
    expect(vault.active()).toBe("reading");
  });
});
