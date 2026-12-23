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
vi.mock("@/lib/notices/store", () => {
  throw new Error("the demo imported the notices store");
});
vi.mock("@/lib/realtime", () => {
  throw new Error("the demo imported the event stream");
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

/** Make the demo's frame measure narrow: a phone, or the frame's slot on a
 *  wide page. The window is left wide: the frame's own width decides. */
function asPhone() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly report: ResizeObserverCallback) {}
      observe() {
        this.report(
          [{ contentRect: { width: 700 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      disconnect() {}
    },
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

const bell = () => screen.getByRole("button", { name: /^Notifications/ });
const noticeList = () => screen.queryByRole("list", { name: "Notifications" });

describe("demo vault", () => {
  it("starts on a private note, with nothing marked", () => {
    withVault((v) => {
      expect(v.active()).toBe("project-memory");
      expect(v.markFor("habit-tracker", "folder")).toBeNull();
    });
  });

  it("sharing a folder marks it set here and its notes inherited", () => {
    withVault((v) => {
      v.setAccess("release", "folder", "shared");
      expect(v.markFor("release", "folder")).toMatchObject({ level: "shared", inherited: false });
      expect(v.markFor("release/checklist", "file")).toMatchObject({
        level: "shared",
        inherited: true,
        where: "from release",
      });
      v.setAccess("release", "folder", null);
      expect(v.markFor("release", "folder")).toBeNull();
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
      expect(v.markFor("agents", "folder")?.level).toBe("trusted");
      v.goTo("private");
      expect(v.noteById("benchmark")).toBeNull();
      expect(v.rules()).toEqual([]);
      expect(v.proposal()).toBeNull();
    });
  });

  it("asking again for the scene showing keeps what the person did since", () => {
    withVault((v) => {
      v.goTo("shared");
      v.setAccess("team", "folder", "trusted");
      v.goTo("shared");
      expect(v.markFor("team", "folder")?.level).toBe("trusted");
      v.goTo("private");
      expect(v.markFor("team", "folder")).toBeNull();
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
      v.closeNoteTab("conventions");
      expect(v.tabs()).toEqual(["hiring-plan"]);
      expect(v.active()).toBe("hiring-plan");
    });
  });
});

describe("AppDemo", () => {
  it("opens folders and notes, and a note opens a tab", () => {
    render(() => <AppDemo />);
    fireEvent.click(row("release"));
    fireEvent.click(row("checklist"));
    const tabs = screen.getByRole("navigation", { name: "Open notes" });
    expect(within(tabs).getByRole("button", { name: "checklist" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("changes a folder's agent access from its menu, by keyboard", async () => {
    render(() => <AppDemo />);
    fireEvent.keyDown(row("habit-tracker"), { key: "F10", shiftKey: true });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Shared/ }));
    expect(row("habit-tracker").querySelector("svg")).toHaveAttribute("data-access-mark", "shared");
  });

  it("shows the agent's proposal and accepts it", () => {
    const vault = vaultAt("proposed");
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByRole("button", { name: /1 to review/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
    expect(screen.getByText(PROPOSAL.after)).toBeInTheDocument();
  });

  it.each<[DemoScene, string, RegExp]>([
    ["private", "Notifications", /Claude Code connected/],
    ["shared", "Notifications, 1 new", /Codex connected/],
    ["proposed", "Notifications, 1 new", /proposal.*Claude Desktop/],
    ["trusted", "Notifications, 1 new", /changes.*Claude Code/],
  ])("the bell in the %s scene counts what is new and lists it", (scene, name, newest) => {
    render(() => <AppDemo vault={vaultAt(scene)} />);
    expect(bell()).toHaveAccessibleName(name);
    expect(noticeList()).toBeNull();
    fireEvent.click(bell());
    const lines = within(noticeList() as HTMLElement).getAllByRole("listitem");
    expect(lines[0]).toHaveTextContent(newest);
    // Opening the list is reading it, and nothing in it leads off the page.
    expect(bell()).toHaveAccessibleName("Notifications");
    expect(screen.queryByRole("link")).toBeNull();
  });

  it.each<[string, (v: DemoVault) => void, DemoScene]>([
    ["a press outside it", () => fireEvent.pointerDown(document.body), "shared"],
    ["Escape", () => fireEvent.keyDown(document.body, { key: "Escape" }), "shared"],
    ["a new scene", (v) => v.goTo("trusted"), "trusted"],
  ])("the notices close on %s", (_what, close, sceneAfter) => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    fireEvent.click(bell());
    fireEvent.pointerDown(noticeList() as HTMLElement);
    expect(noticeList()).toBeInTheDocument();
    close(vault);
    expect(noticeList()).toBeNull();
    expect(vault.scene()).toBe(sceneAfter);
  });

  it("a notice about a note opens it", () => {
    const vault = vaultAt("proposed");
    render(() => <AppDemo vault={vault} />);
    vault.openNote("release-post");
    fireEvent.click(bell());
    fireEvent.click(screen.getByRole("button", { name: /1 proposal from/ }));
    expect(vault.active()).toBe(PROPOSAL.noteId);
    expect(noticeList()).toBeNull();
    expect(document.activeElement).toBe(bell());
  });

  it("clears the notices until the scene comes round again", () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    fireEvent.click(bell());
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(noticeList()).toBeNull();
    vault.goTo("private");
    vault.goTo("shared");
    expect(bell()).toHaveAccessibleName("Notifications, 1 new");
  });

  it("the trusted scene opens the agent's note and says where it came from", () => {
    const vault = vaultAt("trusted");
    render(() => <AppDemo vault={vault} />);
    expect(screen.getByTestId("note-origin")).toHaveTextContent(/from Claude Code/);
    expect(screen.getByTestId("note-access")).toHaveTextContent("Trusted · from agents");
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
    fireEvent.click(screen.getByRole("button", { name: "Close conventions" }));
    expect(vault.tabs()).toEqual(["hiring-plan"]);
    expect(screen.getByText("Second backend hire")).toBeInTheDocument();
  });

  it("opens a note row's menu with the menu key and returns focus to the row", async () => {
    const vault = vaultAt("shared");
    render(() => <AppDemo vault={vault} />);
    const note = row("decisions");
    note.focus();
    fireEvent.keyDown(note, { key: "ContextMenu" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Private/ }));
    expect(vault.markFor("platform/decisions", "file")?.level).toBe("private");
    expect(document.activeElement).toBe(row("decisions"));
  });

  it("each step is a different developer's vault, and the demo says whose", () => {
    expect(Object.values(SCENES).map((s) => s.owner)).toEqual([
      "A solo developer's vault",
      "A team lead's vault",
      "An open-source maintainer's vault",
      "A backend engineer's vault",
    ]);
    const vault = vaultAt("proposed");
    render(() => <AppDemo vault={vault} />);
    expect(
      screen.getByRole("region", { name: /An open-source maintainer's vault/ }),
    ).toBeInTheDocument();
  });

  it("the agent's proposal rewrites the architecture note in the maintainer's docs", () => {
    const note = SCENES.proposed.notes.find((n) => n.id === PROPOSAL.noteId);
    expect(note?.path).toBe("docs/architecture");
    expect(SCENES.proposed.rules).toEqual([
      { folderPath: "docs", kind: "folder", access: "shared" },
    ]);
  });

  it("all sample text is plain ASCII", () => {
    const text = JSON.stringify(SCENES);
    expect(text).toMatch(/^[\x20-\x7e]*$/);
  });

  it("every scene's tabs, proposal and notices point at what is in its own vault", () => {
    for (const s of Object.values(SCENES)) {
      const ids = new Set(s.notes.map((n) => n.id));
      expect(s.tabs.every((t) => ids.has(t))).toBe(true);
      expect(ids.has(s.active)).toBe(true);
      if (s.proposal) {
        const block = s.notes.find((n) => n.id === s.proposal?.noteId)?.body[s.proposal.block];
        expect(block?.kind).toBe("p");
      }
      for (const n of s.notices) if (n.noteId) expect(ids.has(n.noteId)).toBe(true);
      // The bell tells of as many proposals as the review count.
      const told = s.notices.filter((n) => n.kind === "proposal");
      expect(told.reduce((sum, n) => sum + n.count, 0)).toBe(s.proposal ? 1 : 0);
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

describe("AppDemo in a narrow frame", () => {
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
    fireEvent.click(row("open-questions"));
    expect(vault.explorerOpen()).toBe(false);
    expect(vault.active()).toBe("open-questions");
  });
});
