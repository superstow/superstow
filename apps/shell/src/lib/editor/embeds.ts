import { DOMSerializer, type Fragment, type Node } from "prosemirror-model";
import { NodeSelection, Plugin } from "prosemirror-state";
import type { EditorView, NodeView } from "prosemirror-view";
import { schema, wikilinkLabel } from "./schema";
import { markdownToDoc } from "./serialise";
import { type LinkHere, scrollToHeading } from "./wikilinks";

/**
 * Embeds in the editor (the `embed` atom, `![[Name]]`): the note it names,
 * shown inline and read only, with a control that opens it. `![[Name#Heading]]`
 * shows only that heading's section. The atom itself is unchanged, so the
 * saved markdown and an export keep `![[...]]` as written.
 *
 * - One that names no note reads as an unresolved link.
 * - One that leads back to a note it is shown inside (itself, or through other
 *   embeds) stops with a short note, and nesting stops at `MAX_EMBED_DEPTH`.
 * - The links in an embedded note are resolved from that note and open its
 *   targets; one that names no note is marked and does nothing.
 *
 * What an embed names, its text and what opening it does are the caller's.
 * Text not held yet is asked for (`load`) and shown on the next
 * `refreshEmbeds`; a refresh redraws only the embeds whose targets or text
 * changed. An embed's text is drawn only once it nears the screen.
 */

/** A note an embed or a link in one names. */
export type EmbedTarget = {
  readonly noteId: string;
  /** Its name, as the open control shows it. */
  readonly name: string;
  /** After `#`: the section shown, and where opening it goes. */
  readonly heading: string | null;
};

/** A note's text, as far as it is known. */
export type EmbedText =
  | { readonly kind: "text"; readonly text: string }
  /** Asked for, not here yet. */
  | { readonly kind: "loading" }
  /** Could not be fetched. */
  | { readonly kind: "failed" }
  /** Nothing to show: no text, or text this session cannot read. */
  | { readonly kind: "none" };

export type EmbedHandlers = {
  /** The note being edited: an embed leading back to it stops. Null when it
   *  is not a note yet (a proposed one). */
  hostId(): string | null;
  /** What `inner` (an embed's or a link's text) names, written in the note
   *  `from`, or in the note being edited when null. Null: no note. */
  resolve(inner: string, from: string | null): EmbedTarget | null;
  /** A note's text, as it is held now. */
  text(noteId: string): EmbedText;
  /** Fetch these notes' text, or check it is current. Called often: what is
   *  already held and current costs nothing. */
  load(noteIds: ReadonlyArray<string>): void;
  /** Open a note at a heading. `here` acts on the note being edited. */
  open(target: EmbedTarget, here: LinkHere): void;
};

/** How many embeds deep one is shown: an embed in an embed in an embed. */
export const MAX_EMBED_DEPTH = 3;

/** What a drawing read: each resolution and each text, so a refresh can tell
 *  whether drawing it again would change anything. */
type Reads = {
  readonly resolved: Array<{ inner: string; from: string | null; sig: string | null }>;
  readonly texts: Map<string, EmbedText>;
};

/** Where an embed is drawn: inside which notes' sections, and how deep.
 *  `outline`: its frame only, not its text, until it nears the screen. */
type Place = {
  readonly chain: ReadonlyArray<string>;
  readonly depth: number;
  readonly outline?: boolean;
};

/** An embed's identity for loop checks: a note, or a section of one. */
const keyOf = (t: Pick<EmbedTarget, "noteId" | "heading">) =>
  `${t.noteId}#${t.heading?.trim().toLowerCase() ?? ""}`;

/** All of a target a drawing shows: a change to any of it redraws. */
const sigOf = (t: EmbedTarget | null) =>
  t === null ? null : `${t.noteId}\u0000${t.heading ?? ""}\u0000${t.name}`;

const sameText = (a: EmbedText | undefined, b: EmbedText) =>
  a !== undefined &&
  a.kind === b.kind &&
  (a.kind !== "text" || (b.kind === "text" && a.text === b.text));

/** The target each open control and link in a drawn embed stands for. */
const controls = new WeakMap<Element, EmbedTarget>();

// ── Parsing, cached ──────────────────────────────────────────────────────────

/** Parsed texts by note id, so many embeds of one note, and redraws, parse it
 *  once. Bounded: the oldest goes first. Plaintext: dropped on lock. */
const parsed = new Map<string, { readonly text: string; readonly doc: Node }>();
const PARSED_KEPT = 200;

/** Drop every parsed text: the vault was locked. */
export function forgetParsedEmbeds(): void {
  parsed.clear();
}

/** How many parsed texts are held, for tests. */
export function parsedEmbedCount(): number {
  return parsed.size;
}

function parse(noteId: string, text: string): Node {
  const hit = parsed.get(noteId);
  if (hit?.text === text) return hit.doc;
  const doc = markdownToDoc(text);
  parsed.delete(noteId);
  parsed.set(noteId, { text, doc });
  if (parsed.size > PARSED_KEPT) {
    const oldest = parsed.keys().next().value;
    if (oldest !== undefined) parsed.delete(oldest);
  }
  return doc;
}

/**
 * The top-level blocks of `doc` under the heading `heading` names, the heading
 * included, up to the next heading at its level or above. Matched as a link
 * to a heading is (case and surrounding space ignored; for `A#B`, a heading
 * `B` too). Null when there is none.
 */
export function sectionOf(doc: Node, heading: string): Fragment | null {
  const wanted = [heading, heading.slice(heading.lastIndexOf("#") + 1)].map((h) =>
    h.trim().toLowerCase(),
  );
  for (const want of wanted) {
    let start = -1;
    let level = 0;
    let end = doc.childCount;
    for (let i = 0; i < doc.childCount; i++) {
      const child = doc.child(i);
      if (child.type !== schema.nodes.heading) continue;
      const lvl = child.attrs.level as number;
      if (start < 0) {
        if (child.textContent.trim().toLowerCase() === want) {
          start = i;
          level = lvl;
        }
      } else if (lvl <= level) {
        end = i;
        break;
      }
    }
    if (start >= 0) {
      let from = 0;
      for (let i = 0; i < start; i++) from += doc.child(i).nodeSize;
      let to = from;
      for (let i = start; i < end; i++) to += doc.child(i).nodeSize;
      return doc.content.cut(from, to);
    }
  }
  return null;
}

// ── Drawing ──────────────────────────────────────────────────────────────────

const base = DOMSerializer.fromSchema(schema);

function el(tag: string, cls: string, text?: string): HTMLElement {
  const out = document.createElement(tag);
  out.className = cls;
  if (text !== undefined) out.textContent = text;
  return out;
}

/** A short note in place of an embed's text. */
const noteEl = (text: string) => el("span", "mv-embed-frame__note", text);

/**
 * Draw the embed `inner`, written in note `from` (null: the note being
 * edited), into `into`: its frame, open control and text, or an unresolved
 * link. Reads go into `reads`.
 */
function drawEmbed(
  into: HTMLElement,
  inner: string,
  from: string | null,
  place: Place,
  handlers: EmbedHandlers,
  reads: Reads,
): void {
  const selected = into.classList.contains("ProseMirror-selectednode");
  into.replaceChildren();
  into.className = "mv-embed-frame";
  if (selected) into.classList.add("ProseMirror-selectednode");

  const target = handlers.resolve(inner, from);
  reads.resolved.push({ inner, from, sig: sigOf(target) });
  if (!target) {
    into.removeAttribute("role");
    into.removeAttribute("aria-label");
    into.classList.add("mv-embed-frame--unresolved");
    into.textContent = wikilinkLabel(inner);
    return;
  }

  // A boundary for a screen reader: the embedded note's headings and lists
  // are not the host note's.
  into.setAttribute("role", "group");
  into.setAttribute("aria-label", `Embedded note: ${target.name}`);
  const bar = el("span", "mv-embed-frame__bar");
  const open = el("button", "mv-embed-frame__open", target.name);
  open.setAttribute("type", "button");
  open.setAttribute("data-embed-open", "");
  open.setAttribute(
    "aria-label",
    target.heading ? `Open ${target.name}, section ${target.heading}` : `Open ${target.name}`,
  );
  if (target.heading) open.append(el("span", "mv-embed-frame__heading", target.heading));
  controls.set(open, target);
  bar.append(open);
  into.append(bar);

  const key = keyOf(target);
  if (place.chain.includes(key)) {
    into.append(noteEl("This embed leads back to a note it is shown in, so it stops here."));
    return;
  }
  if (place.depth > MAX_EMBED_DEPTH) {
    into.append(noteEl("Embedded too deep to show here. Open it to read it."));
    return;
  }

  if (place.outline) {
    into.append(el("span", "mv-embed-frame__body mv-embed-frame__body--pending"));
    return;
  }

  const text = handlers.text(target.noteId);
  reads.texts.set(target.noteId, text);
  if (text.kind !== "text") {
    into.append(
      noteEl(
        text.kind === "loading"
          ? "Loading..."
          : text.kind === "failed"
            ? "Couldn't load this note."
            : "Nothing to show.",
      ),
    );
    return;
  }

  const doc = parse(target.noteId, text.text);
  const content = target.heading ? sectionOf(doc, target.heading) : doc.content;
  if (!content) {
    into.append(noteEl(`No heading "${target.heading}" in this note.`));
    return;
  }
  const inside: Place = { chain: [...place.chain, key], depth: place.depth + 1 };
  const body = el("span", "mv-embed-frame__body");
  body.append(serializerFor(target.noteId, inside, handlers, reads).serializeFragment(content));
  into.append(body);
}

/** The schema's serializer, with links resolved from note `from` and embeds
 *  drawn nested. */
function serializerFor(
  from: string,
  place: Place,
  handlers: EmbedHandlers,
  reads: Reads,
): DOMSerializer {
  return new DOMSerializer(
    {
      ...base.nodes,
      wikilink(node) {
        const inner = node.attrs.inner as string;
        const target = handlers.resolve(inner, from);
        reads.resolved.push({ inner, from, sig: sigOf(target) });
        const link = el(
          "span",
          target ? "mv-wikilink" : "mv-wikilink mv-wikilink--unresolved",
          wikilinkLabel(inner),
        );
        if (target) controls.set(link, target);
        return link;
      },
      embed(node) {
        const nested = document.createElement("span");
        drawEmbed(nested, node.attrs.inner as string, from, place, handlers, reads);
        return nested;
      },
    },
    base.marks,
  );
}

// ── The node view ────────────────────────────────────────────────────────────

/** How near the screen an embed comes before its text is drawn. */
const DRAW_MARGIN = "800px 0px";

/** One watcher per scrolling region, shared by every embed in it: each is
 *  drawn in outline until it nears the screen, so a note of many embeds opens
 *  at the cost of the ones in view. The margin has to be the region's, not
 *  the window's: a region that scrolls clips what is beyond its edge, however
 *  wide the window's margin. */
const watchers = new WeakMap<Element, IntersectionObserver>();
/** For an editor in no scrolling region: the window's. */
let pageWatcher: IntersectionObserver | null = null;
const watched = new WeakMap<Element, { embed: EmbedNodeView; by: IntersectionObserver }>();

const onNear: IntersectionObserverCallback = (entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const near = watched.get(entry.target);
    unwatch(entry.target);
    near?.embed.reveal();
  }
};

/** The scrolling regions editors sit in, by view, once found. */
const scrollers = new WeakMap<EditorView, Element | null>();

/** The nearest region around the editor that scrolls it, or null for the
 *  window. Found once per view, when the view is in the page. */
function scrollerOf(view: EditorView): Element | null {
  const held = scrollers.get(view);
  if (held !== undefined) return held;
  let found: Element | null = null;
  for (let at = view.dom.parentElement; at && at !== document.body; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if (overflow === "auto" || overflow === "scroll" || overflow === "overlay") {
      found = at;
      break;
    }
  }
  if (view.dom.isConnected) scrollers.set(view, found);
  return found;
}

function watcherFor(root: Element | null): IntersectionObserver {
  if (root === null) {
    pageWatcher ??= new IntersectionObserver(onNear, { rootMargin: DRAW_MARGIN });
    return pageWatcher;
  }
  let held = watchers.get(root);
  if (!held) {
    held = new IntersectionObserver(onNear, { root, rootMargin: DRAW_MARGIN });
    watchers.set(root, held);
  }
  return held;
}

/** Watch `dom`, an embed in `view`, until it nears the screen. False where
 *  nothing can watch. */
function watch(dom: Element, view: EditorView, embed: EmbedNodeView): boolean {
  if (typeof IntersectionObserver === "undefined") return false;
  const by = watcherFor(scrollerOf(view));
  watched.set(dom, { embed, by });
  by.observe(dom);
  return true;
}

function unwatch(dom: Element): void {
  watched.get(dom)?.by.unobserve(dom);
  watched.delete(dom);
}

/** The embeds drawn in each view, for a refresh. */
const drawn = new WeakMap<EditorView, Set<EmbedNodeView>>();

class EmbedNodeView implements NodeView {
  readonly dom: HTMLElement;
  private inner: string;
  private reads: Reads = { resolved: [], texts: new Map() };
  /** Drawn in outline until it nears the screen. */
  private outline: boolean;

  constructor(
    node: Node,
    private readonly view: EditorView,
    private readonly handlers: EmbedHandlers,
  ) {
    this.inner = node.attrs.inner as string;
    this.dom = document.createElement("span");
    this.dom.setAttribute("contenteditable", "false");
    this.dom.addEventListener("click", this.onClick);
    const set = drawn.get(view) ?? new Set<EmbedNodeView>();
    drawn.set(view, set);
    set.add(this);
    this.outline = watch(this.dom, view, this);
    this.draw();
  }

  /** It has neared the screen: draw its text. */
  reveal(): void {
    if (!this.outline) return;
    this.outline = false;
    this.draw();
  }

  /** Draw it again when what it read has changed. Asks for its texts again
   *  either way, which costs nothing while they are current. */
  refresh(): void {
    if (this.stale()) this.draw();
    else this.handlers.load([...this.reads.texts.keys()]);
  }

  private stale(): boolean {
    const h = this.handlers;
    for (const r of this.reads.resolved)
      if (sigOf(h.resolve(r.inner, r.from)) !== r.sig) return true;
    for (const [id, text] of this.reads.texts) if (!sameText(text, h.text(id))) return true;
    return false;
  }

  private draw(): void {
    this.reads = { resolved: [], texts: new Map() };
    const host = this.handlers.hostId();
    const chain = host === null ? [] : [keyOf({ noteId: host, heading: null })];
    const place: Place = { chain, depth: 1, outline: this.outline };
    drawEmbed(this.dom, this.inner, null, place, this.handlers, this.reads);
    this.dom.classList.add("mv-embed-node");
    this.dom.setAttribute("data-inner", this.inner);
    const ids = [...this.reads.texts.keys()];
    if (ids.length > 0) this.handlers.load(ids);
  }

  private onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    // The body is not editable, so the browser would follow an ordinary link
    // in it on a plain click, off the app (and the vault would lock). In the
    // note's own text the same link does nothing on a click: so here too.
    const anchor = target?.closest("a[href]");
    if (anchor && this.dom.contains(anchor)) event.preventDefault();
    const control = target?.closest("[data-embed-open], .mv-wikilink");
    if (!control || !this.dom.contains(control)) return;
    event.preventDefault();
    const to = controls.get(control);
    if (to) this.handlers.open(to, here(this.view));
  };

  update(node: Node): boolean {
    if (node.type !== schema.nodes.embed) return false;
    const inner = node.attrs.inner as string;
    if (inner !== this.inner) {
      this.inner = inner;
      this.draw();
    }
    return true;
  }

  selectNode(): void {
    this.dom.classList.add("ProseMirror-selectednode");
  }

  deselectNode(): void {
    this.dom.classList.remove("ProseMirror-selectednode");
  }

  /** The text and controls take their own events; the frame around them
   *  selects the embed, as a click on any atom does. */
  stopEvent(event: Event): boolean {
    const target = event.target instanceof Element ? event.target : null;
    const own = target?.closest(".mv-embed-frame__body, [data-embed-open]");
    return own !== null && own !== undefined && this.dom.contains(own);
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.dom.removeEventListener("click", this.onClick);
    unwatch(this.dom);
    drawn.get(this.view)?.delete(this);
  }
}

const here = (view: EditorView): LinkHere => ({
  scrollToHeading: (heading) => scrollToHeading(view, heading),
});

/** The editor's embeds. Without handlers one shows as its source. */
export function embedPlugin(handlers: EmbedHandlers): Plugin {
  return new Plugin({
    props: {
      nodeViews: {
        embed: (node, view) => new EmbedNodeView(node, view, handlers),
      },
      handleKeyDown(view, event) {
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return false;
        const sel = view.state.selection;
        if (!(sel instanceof NodeSelection) || sel.node.type !== schema.nodes.embed) return false;
        const target = handlers.resolve(sel.node.attrs.inner as string, null);
        if (target) handlers.open(target, here(view));
        return true;
      },
    },
  });
}

/** Draw embeds again where what they show has changed: the notes, or text
 *  that has landed. */
export function refreshEmbeds(view: EditorView): void {
  for (const embed of drawn.get(view) ?? []) embed.refresh();
}
