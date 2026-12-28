/**
 * The note drawer: frontmatter as plain YAML, the notes that point at this
 * one, and the agent origin line.
 */

import { cleanup, fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { NoteRightPane } from "@/components/notes/NoteRightPane";
import type { Frontmatter } from "@/lib/api/types";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { flushOpenEditors } from "@/lib/notes/unsaved-edits";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { store as fakeStore, seed } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// NoteRightPane uses useNavigate (the "Referenced by" rows), so renders need a
// router.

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

describe("NoteRightPane (properties as a list)", () => {
  /** The note's properties as they are now; a test sets them as another
   *  device or an agent would. */
  let setShown: (next: Frontmatter) => void = () => {};
  let shownNow: () => Frontmatter = () => ({});
  function renderList(frontmatter: Frontmatter, onChange: (next: Frontmatter) => unknown) {
    const [shown, set] = createSignal(frontmatter);
    setShown = set;
    shownNow = shown;
    renderRouted(() => <NoteRightPane frontmatter={shown()} onChange={onChange} />);
  }
  /** Types `text` into the box named `name` and leaves it, as a person would. */
  function typeIn(name: string, text: string) {
    const box = screen.getByRole("textbox", { name });
    fireEvent.focusIn(box);
    fireEvent.input(box, { target: { value: text } });
    fireEvent.change(box);
    fireEvent.focusOut(box);
    // The box typed in stays on the page, with its name, so the caret and a
    // screen reader's place hold.
    expect(box.isConnected).toBe(true);
    expect(box).toHaveAccessibleName(name);
  }

  it("shows each property as a name and a value, a list in brackets", () => {
    renderList({ status: "draft", tags: ["a", "b"], count: 3 }, () => {});
    const names = screen.getAllByRole("textbox", { name: /^Property name \d+$/ });
    expect(names.map((box) => (box as HTMLInputElement).value)).toEqual([
      "status",
      "tags",
      "count",
    ]);
    expect(screen.getByRole("textbox", { name: "Value of tags" })).toHaveValue("[a, b]");
    // Named once: by the pane's heading, not again above the fields.
    expect(screen.queryByText("properties")).toBeNull();
  });

  // Every edit saves the whole mapping, and an untouched value comes back
  // exactly as it was: text that reads as a number stays text, a list stays
  // a list, an empty value stays empty.
  const kept = { n: "2", tags: ["x, y", "z"], empty: null, flag: true };
  it.each<{ name: string; act: () => void; saved: Frontmatter }>([
    {
      name: "changing a value",
      act: () => typeIn("Value of status", "done"),
      saved: { status: "done", ...kept },
    },
    {
      name: "typing a number",
      act: () => typeIn("Value of status", "7"),
      saved: { status: 7, ...kept },
    },
    {
      name: "typing a list",
      act: () => typeIn("Value of status", "[one, two]"),
      saved: { status: ["one", "two"], ...kept },
    },
    {
      name: "renaming a property",
      act: () => typeIn("Property name 1", "state"),
      saved: { state: "draft", ...kept },
    },
    {
      name: "removing a property",
      act: () => fireEvent.click(screen.getByRole("button", { name: "Remove status" })),
      saved: kept,
    },
    {
      name: "adding a property",
      act: () => {
        fireEvent.click(screen.getByRole("button", { name: "Add property" }));
        fireEvent.input(screen.getByRole("textbox", { name: "Property name 6" }), {
          target: { value: "owner" },
        });
        typeIn("Value of owner", "Sam: lead");
      },
      saved: { status: "draft", ...kept, owner: "Sam: lead" },
    },
    {
      // A shortcut, the palette or a lock takes the pane away with the caret
      // still in the box, so the box is never left and says no change.
      name: "a value still being typed when the pane goes",
      act: () => {
        const box = screen.getByRole("textbox", { name: "Value of status" });
        fireEvent.focusIn(box);
        fireEvent.input(box, { target: { value: "done" } });
        cleanup();
      },
      saved: { status: "done", ...kept },
    },
    {
      // Saved as the box is left: what changed meanwhile is kept too.
      name: "a value typed while another device adds a property",
      act: () => {
        const box = screen.getByRole("textbox", { name: "Value of status" });
        fireEvent.focusIn(box);
        fireEvent.input(box, { target: { value: "done" } });
        setShown({ status: "draft", ...kept, owner: "Sam" });
        fireEvent.change(box);
        fireEvent.focusOut(box);
      },
      saved: { status: "done", ...kept, owner: "Sam" },
    },
    {
      // A value on two lines can only be shown as text, so the list goes
      // with the caret still in the box.
      name: "a value typed while an agent adds one on two lines",
      act: () => {
        const box = screen.getByRole("textbox", { name: "Value of status" });
        fireEvent.focusIn(box);
        fireEvent.input(box, { target: { value: "done" } });
        setShown({ status: "draft", ...kept, notes: "one\ntwo" });
      },
      saved: { status: "done", ...kept, notes: "one\ntwo" },
    },
  ])("saves $name, keeping the rest as it was", ({ act, saved }) => {
    const onChange = vi.fn();
    renderList({ status: "draft", ...kept }, onChange);
    act();
    expect(onChange).toHaveBeenLastCalledWith(saved);
  });

  // Each edit shows in the note at once, before its save lands, and the caret
  // stays in the list: Return, or a click from one box to the next.
  const type = (name: string, text: string) => {
    const box = screen.getByRole("textbox", { name });
    fireEvent.focusIn(box);
    fireEvent.input(box, { target: { value: text } });
    fireEvent.change(box);
  };
  const press = (name: string) => {
    const button = screen.getByRole("button", { name });
    fireEvent.focusIn(button);
    fireEvent.click(button);
  };
  const addOwner = () => {
    press("Add property");
    type("Property name 3", "owner");
    type("Value of owner", "Sam");
  };
  it.each<{ name: string; act: () => void; left: Frontmatter }>([
    {
      name: "a property added, then removed",
      act: () => {
        addOwner();
        press("Remove owner");
      },
      left: { status: "draft", n: "2" },
    },
    {
      name: "a property added, renamed, then removed",
      act: () => {
        addOwner();
        type("Property name 3", "lead");
        press("Remove lead");
      },
      left: { status: "draft", n: "2" },
    },
    {
      name: "a property removed, then added again",
      act: () => {
        press("Remove status");
        press("Add property");
        type("Property name 2", "status");
        type("Value of status", "draft");
      },
      left: { status: "draft", n: "2" },
    },
    {
      name: "a value changed, then changed back",
      act: () => {
        type("Value of status", "done");
        type("Value of status", "draft");
      },
      left: { status: "draft", n: "2" },
    },
    {
      name: "a property renamed twice",
      act: () => {
        type("Property name 1", "state");
        type("Property name 1", "stage");
      },
      left: { stage: "draft", n: "2" },
    },
    {
      name: "a property renamed, then renamed back",
      act: () => {
        type("Property name 1", "state");
        type("Property name 1", "status");
      },
      left: { status: "draft", n: "2" },
    },
    {
      // Only what was edited here is this list's to say.
      name: "a value changed back, beside one another device changed meanwhile",
      act: () => {
        type("Value of status", "done");
        setShown({ status: "done", n: "9" });
        type("Value of status", "draft");
      },
      left: { status: "draft", n: "9" },
    },
    {
      name: "a value changed back, then set by another device before the next edit",
      act: () => {
        type("Value of status", "done");
        type("Value of status", "draft");
        setShown({ status: "final", n: "2" });
        type("Value of n", "3");
      },
      left: { status: "final", n: 3 },
    },
    {
      name: "a property removed, then added by another device before the next edit",
      act: () => {
        addOwner();
        press("Remove owner");
        setShown({ status: "draft", n: "2", owner: "Kim" });
        type("Value of n", "3");
      },
      left: { status: "draft", n: 3, owner: "Kim" },
    },
  ])("leaves the note as the list last showed it: $name", ({ act, left }) => {
    renderList({ status: "draft", n: "2" }, (next) => setShown(next));
    act();
    expect(shownNow()).toEqual(left);
  });

  // The failure can take the properties back past the saves before it, or not.
  it.each<{
    name: string;
    before: () => void;
    failing: () => void;
    shownAfter: Frontmatter;
    left: Frontmatter;
  }>([
    {
      name: "a value set before it",
      before: () => type("Value of status", "done"),
      failing: () => type("Value of n", "3"),
      shownAfter: { status: "draft", n: "2" },
      left: { status: "done", n: 4 },
    },
    {
      name: "the removal that failed",
      before: addOwner,
      failing: () => press("Remove owner"),
      shownAfter: { status: "draft", n: "2", owner: "Sam" },
      left: { status: "draft", n: 4 },
    },
  ])("says again after a failed save: $name", async ({ before, failing, shownAfter, left }) => {
    let fails = false;
    renderList({ status: "draft", n: "2" }, async (next) => {
      setShown(fails ? shownAfter : next);
      if (fails) throw new Error("offline");
    });
    before();
    fails = true;
    failing();
    await screen.findByRole("alert");
    fails = false;
    type("Value of n", "4");
    expect(shownNow()).toEqual(left);
  });

  it.each<{ name: string; act: () => void; text: string; says: RegExp }>([
    {
      name: "a name it can't store",
      act: () => typeIn("Property name 1", "bad.key"),
      text: "bad.key",
      says: /usable key/,
    },
    {
      name: "a name twice",
      act: () => typeIn("Property name 1", "n"),
      text: "n",
      says: /two properties called "n"/,
    },
    {
      name: "a list it can't read",
      act: () => typeIn("Value of status", "[open"),
      text: "[open",
      says: /\[one, two\]/,
    },
    {
      // Back to the list would drop the text box, and the text in it.
      name: "text that doesn't parse, when switching back to the list",
      act: () => {
        fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
        const area = screen.getByRole("textbox", { name: "Properties as text" });
        fireEvent.focus(area);
        fireEvent.input(area, { target: { value: "status: [open" } });
        fireEvent.blur(area);
        fireEvent.click(screen.getByRole("button", { name: "Edit as a list" }));
      },
      text: "status: [open",
      says: /isn't saved/,
    },
    {
      // To the text would drop the list's rows, and the value in them.
      name: "a value that doesn't save, when switching to text",
      act: () => {
        typeIn("Value of status", "[open");
        fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
      },
      text: "[open",
      says: /isn't saved/,
    },
  ])("keeps $name on screen, says why, and saves nothing", ({ act, text, says }) => {
    const onChange = vi.fn();
    renderList({ status: "draft", n: 1 }, onChange);
    act();
    expect(onChange).not.toHaveBeenCalled();
    expect(
      screen
        .getAllByRole("alert")
        .map((a) => a.textContent)
        .join(" "),
    ).toMatch(says);
    expect(screen.getAllByRole("textbox").map((b) => (b as HTMLInputElement).value)).toContain(
      text,
    );
  });

  it("carries an import's kept leftovers through an edit, without listing them", () => {
    const onChange = vi.fn();
    renderList({ status: "draft", _import_raw: "weird: {a: 1}\n" }, onChange);
    expect(screen.getAllByRole("textbox", { name: /^Property name \d+$/ })).toHaveLength(1);
    typeIn("Value of status", "done");
    expect(onChange).toHaveBeenLastCalledWith({ status: "done", _import_raw: "weird: {a: 1}\n" });
  });

  it("does not save a value left as it was", () => {
    const onChange = vi.fn();
    renderList({ n: "2" }, onChange);
    typeIn("Value of n", '"2"');
    expect(onChange).not.toHaveBeenCalled();
  });
});

// A lock waits, for a while, for open editors to save before the key goes.
// A property being typed takes part: its save is sent and waited on, in the
// list and in the text alike, and nothing waits once the box is left.
describe("NoteRightPane (a lock waits for a property being typed)", () => {
  it.each([
    {
      view: "the list",
      type: () => {
        const box = screen.getByRole("textbox", { name: "Value of status" });
        fireEvent.focusIn(box);
        fireEvent.input(box, { target: { value: "done" } });
      },
    },
    {
      view: "the text",
      type: () => {
        fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
        const area = screen.getByRole("textbox", { name: "Properties as text" });
        fireEvent.focus(area);
        fireEvent.input(area, { target: { value: "status: done\n" } });
      },
    },
  ])("in $view", async ({ type }) => {
    let land = () => {};
    const onChange = vi.fn(() => new Promise<void>((resolve) => (land = resolve)));
    renderRouted(() => <NoteRightPane frontmatter={{ status: "draft" }} onChange={onChange} />);
    type();

    let settled = false;
    const waiting = flushOpenEditors();
    void waiting?.then(() => (settled = true));
    expect(onChange).toHaveBeenLastCalledWith({ status: "done" });
    await Promise.resolve();
    expect(settled).toBe(false);
    land();
    await waiting;
    expect(settled).toBe(true);
    // The lock then takes the pane away: sent once, not again without the key.
    cleanup();
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("NoteRightPane (frontmatter as YAML)", () => {
  function renderYaml(frontmatter: Frontmatter, onChange: (next: Frontmatter) => void) {
    renderRouted(() => <NoteRightPane frontmatter={frontmatter} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit as text" }));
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

/** A note with one inbound link, through `supersedes`. */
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
      supersedes: "[\u005bApollo]]",
    },
  });
  enableNotesOnClient();
  refetchNotes();
  return target.note_id;
}

describe("NoteRightPane (links from this note)", () => {
  async function seedPricing(frontmatter: Frontmatter) {
    const plan = await transport.notes.createNote({ body: null, path: "Launch plan" });
    const pricing = await transport.notes.createNote({
      body: null,
      path: "work/Pricing",
      frontmatter,
    });
    enableNotesOnClient();
    refetchNotes();
    const { history } = renderRouted(
      () => (
        <NoteRightPane noteId={pricing.note_id} frontmatter={frontmatter} onChange={() => {}} />
      ),
      `/notes/${pricing.note_id}`,
    );
    await waitFor(() => expect(screen.getByTestId("links-from")).toBeInTheDocument());
    return { history, planId: plan.note_id };
  }

  it("lists each link under its key, and opens the note it resolves to", async () => {
    const { history, planId } = await seedPricing({
      project: "[\u005bLaunch plan#Goals|the plan]]",
      status: "draft",
    });
    const row = screen.getByTestId("links-from-row");
    expect(row).toHaveTextContent("project");
    const link = within(row).getByRole("button", { name: "Launch plan" });
    expect(link).not.toHaveAttribute("data-unresolved");
    fireEvent.click(link);
    await waitFor(() => expect(history.get()).toBe(`/notes/${planId}`));
  });

  it("dims an unresolved link, and clicking it makes the note where the link says", async () => {
    const { history } = await seedPricing({
      client: "[\u005bAcme]]",
      related: ["[\u005bclients/Big Co]]"],
    });
    const links = screen.getAllByTestId("links-from-row").map((r) => within(r).getByRole("button"));
    expect(links.map((l) => l.textContent)).toEqual(["Acme", "clients/Big Co"]);
    for (const l of links) {
      expect(l).toHaveAttribute("data-unresolved");
      expect(l).toHaveAccessibleDescription(/no note yet/i);
    }

    fireEvent.click(links[1] as HTMLElement);
    await waitFor(async () => {
      const made = (await transport.notes.list()).find((n) => n.path === "clients/Big Co");
      expect(made).toBeDefined();
      expect(history.get()).toBe(`/notes/${made?.note_id}`);
    });

    // The list follows the notes, so the row is looked up again.
    fireEvent.click(screen.getByRole("button", { name: "Acme" }));
    await waitFor(async () => {
      const made = (await transport.notes.list()).find((n) => n.path === "Acme");
      expect(made).toBeDefined();
      expect(history.get()).toBe(`/notes/${made?.note_id}`);
    });
  });

  it("makes an anchored link's note at the top level, without the slash", async () => {
    const { history } = await seedPricing({ parent: "[\u005b/Roadmap]]" });
    fireEvent.click(screen.getByRole("button", { name: "/Roadmap" }));
    await waitFor(async () => {
      const made = (await transport.notes.list()).find((n) => n.path === "Roadmap");
      expect(made).toBeDefined();
      expect(history.get()).toBe(`/notes/${made?.note_id}`);
    });
  });

  it("does not make a note whose name holds a character links use, and says why", async () => {
    await seedPricing({ parent: "[\u005bPlan^draft]]" });
    const before = (await transport.notes.list()).length;
    fireEvent.click(screen.getByRole("button", { name: "Plan^draft" }));
    expect(await screen.findByText(/used for links between notes/)).toBeInTheDocument();
    expect(await transport.notes.list()).toHaveLength(before);
  });

  it("shows no list for a note with no links", async () => {
    renderRouted(() => <NoteRightPane noteId="x" frontmatter={{ a: "b" }} onChange={() => {}} />);
    expect(screen.queryByTestId("links-from")).not.toBeInTheDocument();
  });
});

describe("NoteRightPane (referenced by)", () => {
  it("lists notes whose refs point at this note, and hides the panel otherwise", async () => {
    const targetId = await seedNoteWithReferrer();
    renderRouted(() => (
      <NoteRightPane
        noteId={targetId}
        frontmatter={{ status: "accepted", date: "2026-06-13" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("referenced-by")).toBeInTheDocument());
    const rows = screen.getAllByTestId("referenced-by-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("A thought");
  });

  it("lists links in other notes' text with their line, saying so while it reads", async () => {
    const plan = await transport.notes.createNote({ body: null, path: "Launch plan" });
    await transport.notes.createNote({
      body: "intro\n\nSee [\u005bLaunch plan]] for dates\n\n`[\u005bLaunch plan]]`",
      path: "Pricing",
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const texts = transport.notes.textsForLinks.bind(transport.notes);
    const spy = vi.spyOn(transport.notes, "textsForLinks").mockImplementation(async (ids) => {
      await gate;
      return texts(ids);
    });
    onTestFinished(() => spy.mockRestore());
    enableNotesOnClient();
    refetchNotes();
    renderRouted(() => (
      <NoteRightPane noteId={plan.note_id} frontmatter={{}} onChange={() => {}} />
    ));
    await waitFor(() => expect(screen.getByTestId("mentioned-in-loading")).toBeInTheDocument());
    release();
    await waitFor(() => expect(screen.getAllByTestId("mentioned-in-row")).toHaveLength(1));
    expect(screen.queryByTestId("mentioned-in-loading")).not.toBeInTheDocument();
    const row = screen.getByTestId("mentioned-in-row");
    expect(row).toHaveTextContent("Pricing");
    expect(row).toHaveTextContent("See [\u005bLaunch plan]] for dates");
  });

  it("omits the panel when no note refs this one", async () => {
    await seedNoteWithReferrer();
    renderRouted(() => (
      <NoteRightPane
        noteId="note-with-no-inbound-refs"
        frontmatter={{ date: "2026-06-13" }}
        onChange={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("properties-list")).toBeInTheDocument());
    expect(screen.queryByTestId("referenced-by")).not.toBeInTheDocument();
  });

  it("shows a read-only origin line resolved to the pairing label", async () => {
    renderRouted(() => (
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
    const list = vi.spyOn(transport.bridges, "list").mockRejectedValue(new Error("502"));
    onTestFinished(() => list.mockRestore());
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => quiet.mockRestore());
    renderRouted(() => (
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
    const list = vi.spyOn(transport.bridges, "list").mockReturnValue(new Promise<never>(() => {}));
    onTestFinished(() => list.mockRestore());
    renderRouted(() => (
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
    renderRouted(() => (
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
    renderRouted(() => (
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
    renderRouted(() => <NoteRightPane frontmatter={{}} noteId="note-y" onChange={() => {}} />);
    expect(screen.getByTestId("note-origin").textContent).toBe("originSuperstow");
  });

  it("says Imported for a note the import wrote", () => {
    renderRouted(() => (
      <NoteRightPane frontmatter={{}} noteId="note-y" imported onChange={() => {}} />
    ));
    expect(screen.getByTestId("note-origin").textContent).toBe("originImported");
  });

  it("says a disconnected bridge when the pairing is no longer listed", async () => {
    renderRouted(() => (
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
    renderRouted(() => (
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
    renderRouted(() => (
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
    renderRouted(() => <NoteRightPane frontmatter={{}} onChange={() => {}} />);
    expect(screen.queryByRole("button", { name: /collapse/i })).not.toBeInTheDocument();
  });

  it("explains properties behind the info button", () => {
    renderRouted(() => <NoteRightPane frontmatter={{}} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "About properties" }));
    const tip = screen.getByRole("note", { name: "About properties" }).textContent ?? "";
    expect(tip).toContain("YAML");
    expect(tip).toContain("plain markdown");
    expect(tip).toContain("Tip:");
  });

  it("ties the meta line and referenced by to a saved note, true in the review rail too", () => {
    renderRouted(() => <NoteRightPane frontmatter={{}} onChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "About properties" }));
    const tip = screen.getByRole("note", { name: "About properties" });
    expect(tip.textContent).toContain(
      "Once a note is saved, Superstow shows its status and date on the line above the title",
    );
    expect(tip.textContent).toContain('A value written as "[\u005bNote name]]" links to that note');
    // The section's name is set apart from the sentence, as the drawer shows it.
    const label = within(tip).getByText("referenced by");
    expect(label.tagName).toBe("SPAN");
    expect(label).toHaveClass("font-mono");
  });
});
