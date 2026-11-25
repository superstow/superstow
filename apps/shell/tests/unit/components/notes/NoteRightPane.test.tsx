/**
 * The note drawer: frontmatter as plain YAML, the notes that point at this
 * one, and the agent origin line.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { NoteRightPane } from "@/components/notes/NoteRightPane";
import type { Frontmatter } from "@/lib/api/types";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { store as fakeStore, seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// NoteRightPane uses useNavigate (the "Referenced by" rows), so renders need a
// Router context.
function renderPane(component: () => JSX.Element) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("NoteRightPane (frontmatter as YAML)", () => {
  function renderYaml(frontmatter: Frontmatter, onChange: (next: Frontmatter) => void) {
    renderPane(() => <NoteRightPane frontmatter={frontmatter} onChange={onChange} />);
    return screen.getByTestId("frontmatter-yaml") as HTMLTextAreaElement;
  }

  it("shows the frontmatter verbatim, a `type` key included", () => {
    const area = renderYaml({ type: "meeting", tags: ["a", "b"] }, () => {});
    expect(area.value).toContain("type: meeting");
    expect(area.value).toContain("- a");
  });

  it("saves the parsed mapping on blur", () => {
    const onChange = vi.fn();
    const area = renderYaml({ status: "draft" }, onChange);
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "status: done\nproject: apollo\n" } });
    fireEvent.blur(area);
    expect(onChange).toHaveBeenCalledWith({ status: "done", project: "apollo" });
  });

  it("does not save unchanged text", () => {
    const onChange = vi.fn();
    const area = renderYaml({ status: "draft" }, onChange);
    fireEvent.focus(area);
    fireEvent.blur(area);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps a draft that does not parse, says why, and saves nothing", () => {
    const onChange = vi.fn();
    const area = renderYaml({ status: "draft" }, onChange);
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "status: [unclosed" } });
    fireEvent.blur(area);
    expect(onChange).not.toHaveBeenCalled();
    expect(area.value).toBe("status: [unclosed");
    expect(screen.getByTestId("frontmatter-yaml-error").textContent).toContain("Not valid YAML");
  });

  it("refuses a nested value and a list at the top level", () => {
    const onChange = vi.fn();
    const area = renderYaml({}, onChange);
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "meta:\n  nested: 1\n" } });
    fireEvent.blur(area);
    expect(screen.getByTestId("frontmatter-yaml-error").textContent).toContain("nested");
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "- one\n- two\n" } });
    fireEvent.blur(area);
    expect(screen.getByTestId("frontmatter-yaml-error").textContent).toContain("key: value");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("a refused save puts the draft back and says why", async () => {
    const onChange = vi.fn(() => Promise.reject(new Error("frontmatter: array too long")));
    const area = renderYaml({ status: "draft" }, onChange);
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "status: done\n" } });
    fireEvent.blur(area);
    await waitFor(() =>
      expect(screen.getByTestId("frontmatter-yaml-error").textContent).toContain(
        "Couldn't save: frontmatter: array too long",
      ),
    );
    expect(area.value).toBe("status: done\n");
  });

  it("clearing the text saves an empty mapping", () => {
    const onChange = vi.fn();
    const area = renderYaml({ status: "draft" }, onChange);
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "" } });
    fireEvent.blur(area);
    expect(onChange).toHaveBeenCalledWith({});
  });
});

/** A note with one inbound ref, through `supersedes`. */
async function seedNoteWithReferrer(): Promise<string> {
  const target = await transport.notes.createNote({ body: null });
  await transport.notes.updateMetadata(target.note_id, {
    path: "Apollo",
    frontmatter: { status: "accepted", date: "2026-06-13" },
  });
  const referrer = await transport.notes.createNote({ body: null });
  await transport.notes.updateMetadata(referrer.note_id, {
    path: "A thought",
    frontmatter: {
      status: "accepted",
      date: "2026-06-13",
      supersedes: target.note_id,
    },
  });
  enableNotesOnClient();
  refetchNotes();
  return target.note_id;
}

describe("NoteRightPane (referenced by)", () => {
  it("lists notes whose refs point at this note, and hides the panel otherwise", async () => {
    const targetId = await seedNoteWithReferrer();
    renderPane(() => (
      <NoteRightPane
        noteId={targetId}
        frontmatter={{ status: "accepted", date: "2026-06-13" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("referenced-by")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const rows = screen.getAllByTestId("referenced-by-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("A thought");
  });

  it("omits the panel when no note refs this one", async () => {
    await seedNoteWithReferrer();
    renderPane(() => (
      <NoteRightPane
        noteId="note-with-no-inbound-refs"
        frontmatter={{ date: "2026-06-13" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("frontmatter-yaml")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByTestId("referenced-by")).not.toBeInTheDocument();
  });

  it("shows a read-only origin line resolved to the pairing label", async () => {
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-x"
        origin={{
          pairing_id: "pair-001",
          model: "claude-opus-4.8",
          prompt_hint: "scaffolded it",
          session_id: "a4f1e0c2-7d3b-4e19-9c05-3f9a2b1c8e7d",
        }}
        onChange={() => {}}
      />
    ));
    // The pairing id resolves async to its human label, not the raw id.
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("Claude Code (dev)"),
    );
    const section = screen.getByTestId("note-origin");
    expect(section.textContent).toContain("claude-opus-4.8");
    expect(section.textContent).toContain("scaffolded it");
    // The opaque session id is shortened for display, never shown in full.
    expect(section.textContent).toContain("a4f1e0c2");
    expect(section.textContent).not.toContain("a4f1e0c2-7d3b");
  });

  it("names no bridge when the pairings fail to load", async () => {
    const list = vi.spyOn(transport.pairings, "list").mockRejectedValue(new Error("502"));
    onTestFinished(() => list.mockRestore());
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    renderPane(() => (
      <RouteErrorBoundary>
        <NoteRightPane
          frontmatter={{}}
          noteId="note-x"
          origin={{ pairing_id: "pair-001" }}
          onChange={() => {}}
        />
      </RouteErrorBoundary>
    ));
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("This page stopped working.")).toBeNull();
    // Without the list it cannot say whether the bridge is still connected, and
    // the raw id means nothing to a person.
    const line = screen.getByTestId("note-origin").textContent;
    expect(line).toContain("from a bridge");
    expect(line).not.toContain("pair-001");
    expect(line).not.toContain("disconnected");
  });

  it("leaves no dangling 'from' while the bridge's name is still loading", async () => {
    // A list that never settles: the drawer is still looking the bridge up.
    const list = vi.spyOn(transport.pairings, "list").mockReturnValue(new Promise<never>(() => {}));
    onTestFinished(() => list.mockRestore());
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-x"
        origin={{ pairing_id: "pair-001", model: "claude-opus-4.8" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() => expect(list).toHaveBeenCalled());
    const line = screen.getByTestId("note-origin-line");
    // Assistive tech is told the value is still coming, and hears no lone "from".
    expect(line.getAttribute("aria-busy")).toBe("true");
    expect(line.textContent).not.toMatch(/\bfrom\b/);
    expect(line.textContent).toBe("claude-opus-4.8");
    expect(line.textContent).not.toContain("pair-001");
  });

  it("marks the origin line settled once the bridge's name arrives", async () => {
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-x"
        origin={{ pairing_id: "pair-001", model: "claude-opus-4.8" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() =>
      expect(screen.getByTestId("note-origin-line").textContent).toBe(
        "from Claude Code (dev) · claude-opus-4.8",
      ),
    );
    expect(screen.getByTestId("note-origin-line").getAttribute("aria-busy")).toBeNull();
  });

  it("shows the session id on the origin line when the model is absent", async () => {
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-z"
        origin={{ pairing_id: "pair-001", session_id: "b81d5c93-2f6a-4c07" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("Claude Code (dev)"),
    );
    expect(screen.getByTestId("note-origin").textContent).toContain("b81d5c93");
  });

  it("says Superstow for a note with no record of where it came from", () => {
    renderPane(() => (
      <NoteRightPane frontmatter={{}} noteId="note-y" onChange={() => {}} />
    ));
    expect(screen.getByTestId("note-origin").textContent).toBe("originSuperstow");
  });

  it("says Imported for a note the import wrote", () => {
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-y"
        imported
        onChange={() => {}}
      />
    ));
    expect(screen.getByTestId("note-origin").textContent).toBe("originImported");
  });

  it("says a disconnected bridge when the pairing is no longer listed", async () => {
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-x"
        origin={{ pairing_id: "pair-gone", model: "claude-opus-4.8" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("from a disconnected bridge"),
    );
    expect(screen.getByTestId("note-origin").textContent).not.toContain("pair-gone");
    expect(screen.getByTestId("note-origin").textContent).toContain("claude-opus-4.8");
  });

  it("says a disconnected bridge once the bridge is disconnected", async () => {
    const pairing = fakeStore.pairings.get("pair-001");
    if (!pairing) throw new Error("seeded pairing missing");
    pairing.revoked_at = "2026-11-25T00:00:00.000Z";
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-x"
        origin={{ pairing_id: "pair-001" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("from a disconnected bridge"),
    );
    expect(screen.getByTestId("note-origin").textContent).not.toContain("Claude Code (dev)");
  });

  it("names the bridge by its current name, after a rename", async () => {
    const pairing = fakeStore.pairings.get("pair-001");
    if (!pairing) throw new Error("seeded pairing missing");
    pairing.label = "Laptop agent";
    renderPane(() => (
      <NoteRightPane
        frontmatter={{}}
        noteId="note-x"
        origin={{ pairing_id: "pair-001" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() =>
      expect(screen.getByTestId("note-origin").textContent).toContain("from Laptop agent"),
    );
  });
});

describe("NoteRightPane (header)", () => {
  it("has no collapse button; the top bar toggle closes the drawer", () => {
    renderPane(() => <NoteRightPane frontmatter={{}} onChange={() => {}} />);
    expect(screen.queryByRole("button", { name: /collapse/i })).not.toBeInTheDocument();
  });

  it("explains frontmatter behind the info button", () => {
    renderPane(() => <NoteRightPane frontmatter={{}} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "About frontmatter" }));
    const tip = screen.getByRole("note", { name: "About frontmatter" }).textContent ?? "";
    expect(tip).toContain("YAML");
    expect(tip).toContain("plain markdown");
    expect(tip).toContain("Tip:");
  });

  it("ties the meta line and referenced by to a saved note, true in the review rail too", () => {
    renderPane(() => <NoteRightPane frontmatter={{}} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "About frontmatter" }));
    const tip = screen.getByRole("note", { name: "About frontmatter" });
    expect(tip.textContent).toContain(
      "Once a note is saved, Superstow shows its status and date on the line above the title",
    );
    // The section's name is set apart from the sentence, as the drawer shows it.
    const label = within(tip).getByText("referenced by");
    expect(label.tagName).toBe("SPAN");
    expect(label).toHaveClass("font-mono");
  });
});
