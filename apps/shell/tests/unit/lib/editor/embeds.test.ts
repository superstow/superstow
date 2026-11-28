/**
 * Embeds in the editor: `![[Name]]` shows that note's text inline, read only,
 * with a way to open it; `![[Name#Heading]]` only that section. A missing
 * target reads as an unresolved link, a loop stops with a short note, nesting
 * stops at a small depth, and the saved markdown never changes.
 */

import { EditorState, NodeSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type EmbedHandlers,
  type EmbedTarget,
  type EmbedText,
  MAX_EMBED_DEPTH,
  refreshEmbeds,
} from "@/lib/editor/embeds";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { editorPlugins } from "@/lib/editor/view";

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

type FakeNote = { id: string; name: string; text?: string };

/** Handlers over a few notes by name. A note's text is loaded only once
 *  `land` is called, unless it was given up front. */
function fake(notes: FakeNote[], host = "host") {
  const byName = new Map(notes.map((n) => [n.name.toLowerCase(), n]));
  const byId = new Map(notes.map((n) => [n.id, n]));
  const loaded = new Map<string, EmbedText>();
  for (const n of notes) if (n.text !== undefined) loaded.set(n.id, { kind: "text", text: n.text });
  const load = vi.fn<(ids: ReadonlyArray<string>) => void>();
  const open = vi.fn<(target: EmbedTarget) => void>();
  const handlers: EmbedHandlers = {
    hostId: () => host,
    resolve(inner, from) {
      const text = inner.split("|")[0] ?? "";
      const hash = text.indexOf("#");
      const name = (hash === -1 ? text : text.slice(0, hash)).trim();
      const heading = hash === -1 ? null : text.slice(hash + 1).trim() || null;
      const note = name === "" ? byId.get(from ?? host) : byName.get(name.toLowerCase());
      return note ? { noteId: note.id, name: note.name, heading } : null;
    },
    text: (id) => loaded.get(id) ?? { kind: "loading" },
    load,
    open,
  };
  return {
    handlers,
    load,
    open,
    land(id: string, text: string) {
      loaded.set(id, { kind: "text", text });
    },
    rename(id: string, name: string) {
      const note = byId.get(id);
      if (!note) return;
      byName.delete(note.name.toLowerCase());
      note.name = name;
      byName.set(name.toLowerCase(), note);
    },
  };
}

function viewOf(md: string, embeds?: EmbedHandlers): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({
      doc: markdownToDoc(md),
      schema,
      plugins: editorPlugins(() => true, undefined, undefined, embeds),
    }),
  });
  views.push(view);
  return view;
}

const frames = (view: EditorView) =>
  Array.from(view.dom.querySelectorAll<HTMLElement>(".mv-embed-node"));
const body = (el: Element) => el.querySelector(".mv-embed-frame__body");

describe("an embed", () => {
  it("shows the target note's text inline, read only", () => {
    const f = fake([{ id: "a", name: "Plan", text: "# Goals\n\nShip **it**." }]);
    const view = viewOf("Before\n\n![[Plan]]\n\nAfter", f.handlers);
    const [frame] = frames(view);
    expect(frame).toBeDefined();
    expect(frame?.getAttribute("contenteditable")).toBe("false");
    expect(body(frame as Element)?.querySelector("h1")?.textContent).toBe("Goals");
    expect(body(frame as Element)?.querySelector("strong")?.textContent).toBe("it");
    expect(frame?.querySelector("[data-embed-open]")?.textContent).toContain("Plan");
  });

  it("saves byte for byte, before and after it renders", () => {
    const md = "Intro\n\n![[Plan#Goals|the goals]] and ![[Missing]]\n\n- [ ] task ![[Plan]]";
    const f = fake([{ id: "a", name: "Plan", text: "# Goals\n\nx" }]);
    const view = viewOf(md, f.handlers);
    refreshEmbeds(view);
    expect(docToMarkdown(view.state.doc)).toBe(docToMarkdown(markdownToDoc(md)));
    expect(docToMarkdown(view.state.doc)).toContain("![[Plan#Goals|the goals]]");
  });

  it("shows only the section under #Heading", () => {
    const text =
      "# Top\n\nintro\n\n## Goals\n\nin goals\n\n### Sub\n\nstill in\n\n## Next\n\nafter";
    const f = fake([{ id: "a", name: "Plan", text }]);
    const view = viewOf("![[Plan#goals]]", f.handlers);
    const shown = body(frames(view)[0] as Element)?.textContent ?? "";
    expect(shown).toContain("in goals");
    expect(shown).toContain("still in");
    expect(shown).not.toContain("intro");
    expect(shown).not.toContain("after");
  });

  it("says so when the heading is not in the note", () => {
    const f = fake([{ id: "a", name: "Plan", text: "# Top\n\nintro" }]);
    const view = viewOf("![[Plan#Nowhere]]", f.handlers);
    const frame = frames(view)[0] as Element;
    expect(frame.querySelector(".mv-embed-frame__note")?.textContent).toMatch(/Nowhere/);
    expect(frame.textContent).not.toContain("intro");
  });

  it("reads as an unresolved link when it names no note", () => {
    const f = fake([]);
    const view = viewOf("![[Missing]]", f.handlers);
    const frame = frames(view)[0] as Element;
    expect(frame.classList.contains("mv-embed-frame--unresolved")).toBe(true);
    expect(frame.textContent).toContain("Missing");
    expect(body(frame)).toBeNull();
  });

  it("stops with a short note when it embeds the note it is in", () => {
    const f = fake([{ id: "host", name: "Self", text: "x ![[Self]]" }]);
    const view = viewOf("![[Self]]", f.handlers);
    const frame = frames(view)[0] as Element;
    expect(frame.querySelector(".mv-embed-frame__note")?.textContent).toMatch(/back/i);
    expect(body(frame)).toBeNull();
  });

  it("stops a loop through other notes", () => {
    const f = fake([
      { id: "a", name: "A", text: "in a ![[B]]" },
      { id: "b", name: "B", text: "in b ![[A]]" },
    ]);
    const view = viewOf("![[A]]", f.handlers);
    const root = frames(view)[0] as HTMLElement;
    // host -> A -> B -> A: the second A stops.
    expect(root.textContent).toContain("in a");
    expect(root.textContent).toContain("in b");
    expect(root.querySelectorAll(".mv-embed-frame__note")).toHaveLength(1);
    expect(root.textContent?.match(/in a/g)).toHaveLength(1);
  });

  it("caps nesting at a small depth", () => {
    const chain = Array.from({ length: MAX_EMBED_DEPTH + 3 }, (_, i) => ({
      id: `n${i}`,
      name: `N${i}`,
      text: `level ${i} ![[N${i + 1}]]`,
    }));
    const f = fake(chain);
    const view = viewOf("![[N0]]", f.handlers);
    const root = frames(view)[0] as HTMLElement;
    expect(root.textContent).toContain(`level ${MAX_EMBED_DEPTH - 1}`);
    expect(root.textContent).not.toContain(`level ${MAX_EMBED_DEPTH}`);
    expect(root.querySelectorAll(".mv-embed-frame__note")).toHaveLength(1);
  });

  it("asks for text it does not hold once, and shows it when it lands", () => {
    const f = fake([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]);
    const view = viewOf("![[A]] ![[B]] ![[A#x]]", f.handlers);
    expect(frames(view)).toHaveLength(3);
    const asked = new Set(f.load.mock.calls.flatMap(([ids]) => ids));
    expect(asked).toEqual(new Set(["a", "b"]));
    expect(frames(view)[0]?.textContent).toMatch(/Loading/);
    f.land("a", "alpha text");
    refreshEmbeds(view);
    expect(frames(view)[0]?.textContent).toContain("alpha text");
  });

  it("leaves an embed whose target has not changed alone on a refresh", () => {
    const f = fake([
      { id: "a", name: "A", text: "alpha" },
      { id: "b", name: "B" },
    ]);
    const view = viewOf("![[A]]\n\n![[B]]", f.handlers);
    const before = body(frames(view)[0] as Element);
    f.land("b", "beta");
    refreshEmbeds(view);
    expect(body(frames(view)[0] as Element)).toBe(before);
    expect(frames(view)[1]?.textContent).toContain("beta");
  });

  it("follows a rename of what it names", () => {
    const f = fake([{ id: "a", name: "A", text: "alpha" }]);
    const view = viewOf("![[A]]", f.handlers);
    f.rename("a", "Renamed");
    refreshEmbeds(view);
    expect(frames(view)[0]?.classList.contains("mv-embed-frame--unresolved")).toBe(true);
  });

  it("opens its note from the open control", () => {
    const f = fake([{ id: "a", name: "Plan", text: "x" }]);
    const view = viewOf("![[Plan#Goals]]", f.handlers);
    const open = frames(view)[0]?.querySelector<HTMLElement>("[data-embed-open]");
    open?.click();
    expect(f.open).toHaveBeenCalledWith(
      expect.objectContaining({ noteId: "a", heading: "Goals" }),
      expect.anything(),
    );
  });

  it("opens its note with Mod-Enter when selected", () => {
    const f = fake([{ id: "a", name: "Plan", text: "x" }]);
    const view = viewOf("![[Plan]]", f.handlers);
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 1)));
    const event = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true });
    const handled = view.someProp("handleKeyDown", (h) => h(view, event));
    expect(handled).toBe(true);
    expect(f.open).toHaveBeenCalledWith(
      expect.objectContaining({ noteId: "a" }),
      expect.anything(),
    );
  });

  it("resolves the links in an embedded note from that note, and opens them", () => {
    const f = fake([
      { id: "a", name: "A", text: "see [[B]], [[Gone]] and [[#Here]]" },
      { id: "b", name: "B", text: "beta" },
    ]);
    const view = viewOf("![[A]]", f.handlers);
    const links = frames(view)[0]?.querySelectorAll<HTMLElement>(".mv-wikilink") ?? [];
    expect(links).toHaveLength(3);
    expect(links[1]?.classList.contains("mv-wikilink--unresolved")).toBe(true);
    links[0]?.click();
    expect(f.open).toHaveBeenLastCalledWith(
      expect.objectContaining({ noteId: "b" }),
      expect.anything(),
    );
    links[2]?.click();
    expect(f.open).toHaveBeenLastCalledWith(
      expect.objectContaining({ noteId: "a", heading: "Here" }),
      expect.anything(),
    );
    links[1]?.click();
    expect(f.open).toHaveBeenCalledTimes(2);
  });

  it("draws its text only once it nears the screen", () => {
    const seen: Array<(entries: Array<Partial<IntersectionObserverEntry>>) => void> = [];
    const observed: Element[] = [];
    class Watcher {
      constructor(cb: (entries: Array<Partial<IntersectionObserverEntry>>) => void) {
        seen.push(cb);
      }
      observe(el: Element) {
        observed.push(el);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", Watcher);
    try {
      const f = fake([{ id: "a", name: "A" }]);
      const view = viewOf("![[A]]", f.handlers);
      const frame = frames(view)[0] as HTMLElement;
      expect(frame.querySelector("[data-embed-open]")?.textContent).toBe("A");
      expect(frame.textContent).not.toMatch(/Loading/);
      expect(f.load).not.toHaveBeenCalled();
      f.land("a", "alpha");
      for (const cb of seen) cb([{ target: frame, isIntersecting: true }]);
      expect(frame.textContent).toContain("alpha");
      expect(observed).toContain(frame);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a click on an ordinary link in an embedded note from leaving the app", () => {
    const f = fake([
      { id: "a", name: "A", text: "see [site](https://example.com) and [here](/x)" },
    ]);
    const view = viewOf("![[A]]", f.handlers);
    const anchors = frames(view)[0]?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [];
    expect(anchors).toHaveLength(2);
    for (const a of anchors) {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      a.dispatchEvent(click);
      expect(click.defaultPrevented).toBe(true);
    }
    expect(f.open).not.toHaveBeenCalled();
  });

  it("watches for nearing the screen from the region that scrolls it", () => {
    const options: Array<IntersectionObserverInit | undefined> = [];
    class Watcher {
      constructor(_cb: unknown, init?: IntersectionObserverInit) {
        options.push(init);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", Watcher);
    const scroller = document.createElement("div");
    scroller.style.overflowY = "auto";
    document.body.append(scroller);
    try {
      const f = fake([{ id: "a", name: "A", text: "alpha" }]);
      const host = document.createElement("div");
      scroller.append(host);
      const view = new EditorView(host, {
        state: EditorState.create({
          doc: markdownToDoc("![[A]]"),
          schema,
          plugins: editorPlugins(() => true, undefined, undefined, f.handlers),
        }),
      });
      views.push(view);
      expect(options.at(-1)?.root).toBe(scroller);
    } finally {
      vi.unstubAllGlobals();
      scroller.remove();
    }
  });

  it("names its frame and its open control for a screen reader", () => {
    const f = fake([{ id: "a", name: "Plan", text: "x" }]);
    const view = viewOf("![[Plan#Goals]] ![[Missing]]", f.handlers);
    const [frame, missing] = frames(view);
    expect(frame?.getAttribute("role")).toBe("group");
    expect(frame?.getAttribute("aria-label")).toBe("Embedded note: Plan");
    expect(frame?.querySelector("[data-embed-open]")?.getAttribute("aria-label")).toBe(
      "Open Plan, section Goals",
    );
    expect(missing?.hasAttribute("role")).toBe(false);
  });

  it("stays the literal source without handlers", () => {
    const view = viewOf("![[Plan]]");
    expect(frames(view)).toHaveLength(0);
    expect(view.dom.querySelector(".mv-embed")?.textContent).toBe("![[Plan]]");
  });
});
