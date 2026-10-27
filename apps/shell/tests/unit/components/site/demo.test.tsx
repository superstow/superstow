/**
 * The landing page's demo: a working copy of the workspace over sample
 * notes. Its tree, marks and tabs come from the app's own code, and nothing
 * it does reaches a server.
 */

import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import { AppDemo } from "@/components/site/demo/AppDemo";
import { DEMO_PROPOSAL } from "@/components/site/demo/demo-data";
import { createDemoVault } from "@/components/site/demo/demo-store";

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
    const vault = createRoot(() => createDemoVault("proposed"));
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByRole("button", { name: /1 to review/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
    expect(screen.getByText(DEMO_PROPOSAL.after)).toBeInTheDocument();
  });

  it("the trusted scene opens the agent's note and says where it came from", () => {
    const vault = createRoot(() => createDemoVault("trusted"));
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByTestId("note-origin")).toHaveTextContent(/from Claude Code/);
    expect(screen.getByTestId("note-access")).toHaveTextContent("Trusted · from scratch");
  });
});
