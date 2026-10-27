import { batch, createMemo, createSignal } from "solid-js";
import type { Access, NoteMetadata, RuleKind } from "@/lib/api/types";
import { type AccessMarkSpec, accessMarkFor } from "@/lib/folders/access-levels";
import { type AccessRule, accessStateOf, parentLevelOf } from "@/lib/folders/sharing";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { closeTab, openTab } from "@/lib/notes/open-tabs";
import { buildNoteTree, type TreeNode } from "@/lib/notes/tree";
import {
  DEMO_AGENT_NOTE,
  DEMO_FOLDERS,
  DEMO_NOTES,
  DEMO_PROPOSAL,
  type DemoBlock,
  type DemoNote,
  type DemoProposal,
  type DemoScene,
  SCENE_SETUP,
} from "./demo-data";

/** A fixed time, so nothing in the demo depends on the clock. */
const SAMPLE_TIME = "2026-01-01T00:00:00Z";

function toMeta(note: DemoNote): NoteMetadata {
  return {
    note_id: note.id,
    path: note.path,
    frontmatter: {},
    structure: null,
    created_at: SAMPLE_TIME,
    updated_at: SAMPLE_TIME,
    deleted_at: null,
  };
}

const DECLARED_FOLDERS = DEMO_FOLDERS.map((folder_path) => ({ folder_path, deleted_at: null }));

/**
 * The demo's state and what a person can do to it. The tree, the access
 * marks and the tab rules are the app's own code (`buildNoteTree`,
 * `accessMarkFor`, `openTab`), run over sample notes, so what the demo shows
 * is what the app would show. Nothing is saved or sent anywhere.
 */
export function createDemoVault(initial: DemoScene = "private") {
  const [notes, setNotes] = createSignal<ReadonlyArray<DemoNote>>(DEMO_NOTES);
  const [rules, setRules] = createSignal<ReadonlyArray<AccessRule>>([]);
  const [open, setOpen] = createSignal<ReadonlySet<string>>(new Set());
  const [tabs, setTabs] = createSignal<ReadonlyArray<string>>([]);
  const [active, setActive] = createSignal<string | null>(null);
  const [proposal, setProposal] = createSignal<DemoProposal | null>(null);
  const [explorerOpen, setExplorerOpen] = createSignal(true);
  const [frontmatterOpen, setFrontmatterOpen] = createSignal(false);
  const [scene, setScene] = createSignal<DemoScene>(initial);

  const byId = createMemo(() => new Map(notes().map((n) => [n.id, n])));
  const tree = createMemo<ReadonlyArray<TreeNode>>(
    () => buildNoteTree(notes().map(toMeta), DECLARED_FOLDERS).live,
  );
  const activeNote = createMemo(() => {
    const id = active();
    return id ? (byId().get(id) ?? null) : null;
  });
  const pending = () => (proposal() ? 1 : 0);

  /** The access mark a row carries, worked out as the explorer does. */
  function markFor(key: string, kind: RuleKind): AccessMarkSpec | null {
    const r = rules();
    return accessMarkFor(
      accessStateOf(key, r, kind),
      () => parentLevelOf(key, r, kind),
      (from) => displayNameFromPath(from) ?? from,
    );
  }

  /** Show a scene. Asking for the one already showing does nothing, so a
   *  page that repeats itself (a scroll observer firing again) does not undo
   *  what the person has done since. */
  function goTo(next: DemoScene) {
    if (started && next === scene()) return;
    started = true;
    const s = SCENE_SETUP[next];
    batch(() => {
      setScene(next);
      setNotes(s.agentNote ? [...DEMO_NOTES, DEMO_AGENT_NOTE] : DEMO_NOTES);
      setRules(s.rules);
      setOpen(new Set(s.open));
      setTabs(s.tabs);
      setActive(s.active);
      setProposal(s.proposal ? DEMO_PROPOSAL : null);
      setFrontmatterOpen(s.frontmatter);
    });
  }
  // The first call sets the scene up even though `scene` already names it.
  let started = false;
  goTo(initial);

  function toggleFolder(path: string) {
    const next = new Set(open());
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setOpen(next);
  }

  function openNote(id: string) {
    batch(() => {
      setTabs(openTab(tabs(), id, active()));
      setActive(id);
    });
  }

  function closeNoteTab(id: string) {
    const { tabs: rest, next } = closeTab(tabs(), id);
    batch(() => {
      setTabs(rest);
      if (id === active()) setActive(next);
    });
  }

  /** As the explorer does: a level sets this row's own rule, null drops it. */
  function setAccess(key: string, kind: RuleKind, access: Access | null) {
    const rest = rules().filter((r) => !(r.folderPath === key && r.kind === kind));
    setRules(access === null ? rest : [...rest, { folderPath: key, kind, access }]);
  }

  function acceptProposal() {
    const p = proposal();
    if (!p) return;
    batch(() => {
      setNotes(
        notes().map((n) =>
          n.id === p.noteId
            ? {
                ...n,
                body: n.body.map(
                  (b, i): DemoBlock =>
                    i === p.block && b.kind === "p" ? { kind: "p", text: p.after } : b,
                ),
              }
            : n,
        ),
      );
      setProposal(null);
    });
  }

  /** The paragraph a proposal rewrites, as it stands. */
  function proposalBefore(p: DemoProposal): string {
    const block = byId().get(p.noteId)?.body[p.block];
    return block?.kind === "p" ? block.text : "";
  }

  return {
    // Reads
    scene,
    notes,
    rules,
    tree,
    tabs,
    active,
    activeNote,
    proposal,
    pending,
    explorerOpen,
    frontmatterOpen,
    isOpen: (path: string) => open().has(path),
    noteById: (id: string) => byId().get(id) ?? null,
    markFor,
    proposalBefore,
    // Actions
    goTo,
    toggleFolder,
    openNote,
    closeNoteTab,
    setAccess,
    acceptProposal,
    discardProposal: () => setProposal(null),
    toggleExplorer: () => setExplorerOpen((o) => !o),
    toggleFrontmatter: () => setFrontmatterOpen((o) => !o),
    closeExplorer: () => setExplorerOpen(false),
  };
}

export type DemoVault = ReturnType<typeof createDemoVault>;
