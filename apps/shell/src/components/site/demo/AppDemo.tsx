import { Key } from "@solid-primitives/keyed";
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { accessLevelItems } from "@/components/chrome/access-menu";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";
import { NoteTabsView } from "@/components/chrome/NoteTabsView";
import { AccessLineView } from "@/components/notes/AccessLineView";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { EditorHeader } from "@/components/notes/EditorHeader";
import { NoteOriginView } from "@/components/notes/NoteOriginView";
import { NOTE_META_LINE, NOTE_TITLE_TYPE } from "@/components/notes/note-typography";
import { PaperSheet } from "@/components/notes/PaperSheet";
import { ProposalPanelView } from "@/components/notes/ProposalPanelView";
import { ToolButtonFace, ToolbarSep, toolbarButton } from "@/components/notes/ToolbarParts";
import { AccessIcon, AccessLabel } from "@/components/primitives/AccessIcon";
import { BrandLockup } from "@/components/primitives/BrandLockup";
import { ContextMenu } from "@/components/primitives/ContextMenu";
import { FolderGroup } from "@/components/primitives/FolderGroup";
import { iconButton } from "@/components/primitives/icon-button";
import { NoteRow } from "@/components/primitives/NoteRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { RuleKind } from "@/lib/api/types";
import { storageReadout } from "@/lib/billing/storage-readout";
import { displayCombo } from "@/lib/keyboard/registry";
import { displayNameFromPath } from "@/lib/notes/display-name";
import type { NoteOrigin } from "@/lib/notes/origin";
import { type TreeNode, treeNodeKey } from "@/lib/notes/tree";
import { isMenuKey, NARROW_QUERY } from "@/lib/ui/workspace-layout";
import type { DemoBlock, DemoNote } from "./demo-data";
import { createDemoVault, type DemoVault } from "./demo-store";

/** A quiet square icon button in the bar. */
const BAR_BUTTON = iconButton({ size: "sm", tone: "quiet" });

const MB = 1024 * 1024;

/** The footer's storage figure: a free plan with a little used. */
const DEMO_STORAGE = storageReadout({
  enabled: true,
  plan: "free",
  paid_through_at: null,
  storage_used: 4.2 * MB,
  storage_limit: 100 * MB,
  bridges_used: 1,
  bridge_limit: 1,
  payments: [],
});

/** A sample note's origin: its agent's, or Superstow, as every note has one. */
function demoOrigin(note: DemoNote): NoteOrigin {
  const o = note.origin;
  return o
    ? {
        kind: "agent",
        from: o.agent,
        provenance: { pairing_id: "sample", model: o.model, prompt_hint: o.hint },
      }
    : { kind: "superstow" };
}

/** The still toolbar: the first groups of the real one, for the look. */
const TOOLBAR: ReadonlyArray<ReadonlyArray<{ readonly icon?: string; readonly glyph?: string }>> = [
  [
    { icon: "i-iconoir-bold" },
    { icon: "i-iconoir-italic" },
    { icon: "i-iconoir-code" },
    { icon: "i-iconoir-link" },
  ],
  [{ glyph: "H1" }, { glyph: "H2" }, { glyph: "H3" }],
  [
    { icon: "i-iconoir-list" },
    { icon: "i-iconoir-numbered-list-left" },
    { icon: "i-iconoir-check-circle" },
    { icon: "i-iconoir-quote" },
  ],
];

type AccessMenu = {
  readonly x: number;
  readonly y: number;
  readonly key: string;
  readonly kind: RuleKind;
};

/**
 * A working copy of the Superstow workspace, with sample notes, for the
 * landing page. Built from the app's own pieces (the frame and its CSS, the
 * explorer rows and access icons, the tab strip, the note page and the
 * proposal panel), so it looks as the app does and follows the same theme.
 *
 * A person can open and close folders, open and close notes, change a row's
 * agent access from its menu (right-click, long press, or Shift+F10), and
 * accept or discard the agent's proposal. Nothing is saved, sent or
 * encrypted: there is no transport, store or key behind it.
 *
 * Pass `vault` to drive it from outside (the landing page moves it through
 * its scenes as the reader scrolls).
 */
export function AppDemo(props: { readonly vault?: DemoVault; readonly class?: string }) {
  const vault = props.vault ?? createDemoVault();
  const [narrow, setNarrow] = createSignal(false);
  // False until the browser has run this: before then the server's markup
  // shows no drawer open, so a phone never paints the explorer over the page
  // and then slides it away.
  const [mounted, setMounted] = createSignal(false);
  const [menu, setMenu] = createSignal<AccessMenu | null>(null);
  const explorerId = `demo-explorer-${createUniqueId()}`;
  // Where focus goes back to when the menu closes: the row that opened it.
  let menuOpener: HTMLElement | null = null;

  onMount(() => {
    const media = typeof window.matchMedia === "function" ? window.matchMedia(NARROW_QUERY) : null;
    if (!media) return;
    const sync = () => {
      // As the app starts on a phone: drawers closed.
      if (media.matches && !narrow()) {
        vault.closeExplorer();
        if (vault.frontmatterOpen()) vault.toggleFrontmatter();
      }
      setNarrow(media.matches);
    };
    sync();
    media.addEventListener("change", sync);
    onCleanup(() => media.removeEventListener("change", sync));
  });
  onMount(() => setMounted(true));

  // As the app does when you go somewhere on a phone: the drawers close, so
  // a new scene shows the page rather than a drawer over it.
  createEffect(
    on(
      vault.scene,
      () => {
        // A menu left open would act on the new scene's rules.
        setMenu(null);
        if (!narrow()) return;
        if (vault.explorerOpen()) vault.toggleExplorer();
        if (vault.frontmatterOpen()) vault.toggleFrontmatter();
      },
      { defer: true },
    ),
  );

  const frontmatterOpen = () => vault.frontmatterOpen() && vault.activeNote() !== null;
  const overlayOpen = () => narrow() && (vault.explorerOpen() || frontmatterOpen());
  const closeDrawers = () => {
    if (vault.explorerOpen()) vault.toggleExplorer();
    if (frontmatterOpen()) vault.toggleFrontmatter();
  };

  function openMenu(e: MouseEvent | KeyboardEvent, key: string, kind: RuleKind) {
    e.preventDefault();
    menuOpener = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    if ("clientX" in e) {
      setMenu({ x: e.clientX, y: e.clientY, key, kind });
      return;
    }
    const rect = (menuOpener ?? (e.target as HTMLElement)).getBoundingClientRect();
    setMenu({ x: rect.left, y: rect.bottom, key, kind });
  }

  function closeMenu() {
    setMenu(null);
    if (menuOpener?.isConnected) menuOpener.focus();
    menuOpener = null;
  }

  function openNote(id: string) {
    vault.openNote(id);
    // On a phone the explorer is a drawer: opening a note goes to it.
    if (narrow() && vault.explorerOpen()) vault.toggleExplorer();
  }

  return (
    <section
      class={`app-frame app-demo ${props.class ?? ""}`}
      data-explorer={vault.explorerOpen() ? "open" : "closed"}
      data-frontmatter={frontmatterOpen() ? "open" : "closed"}
      data-motion="on"
      data-testid="app-demo"
      aria-label={`Superstow demo: ${vault.owner()}, with sample notes. Nothing you do here is saved.`}
    >
      <DemoTopBar vault={vault} frontmatterOpen={frontmatterOpen()} explorerId={explorerId} />

      <div class="app-body">
        <div
          class="app-explorer"
          id={explorerId}
          data-open={(mounted() && vault.explorerOpen()) || undefined}
          inert={!vault.explorerOpen() || undefined}
          aria-hidden={!vault.explorerOpen() || undefined}
        >
          <div class="w-full h-full flex flex-col">
            <div class="flex items-center pl-4 pr-2 pt-2.5 pb-1.5 h-[34px]">
              <span class="eyebrow-label">Vault</span>
            </div>
            <div class="flex-1 overflow-auto py-1">
              <Key each={vault.tree()} by={treeNodeKey}>
                {(node) => (
                  <DemoTreeNode
                    node={node()}
                    depth={0}
                    vault={vault}
                    onOpenNote={openNote}
                    onMenu={openMenu}
                  />
                )}
              </Key>
            </div>
            {/* The footer as the app shows it. Its buttons lead to places the
                demo does not have, so it is a picture here, not controls. */}
            <div inert aria-hidden="true">
              <InstrumentStatusLine
                storage={DEMO_STORAGE}
                onTrash={() => {}}
                onLockVault={() => {}}
              />
            </div>
          </div>
        </div>

        <div class="app-main" inert={overlayOpen() || undefined}>
          <Show when={vault.activeNote()} fallback={<EmptyPage />}>
            {(note) => <DemoNotePage note={note()} vault={vault} />}
          </Show>
        </div>

        <div
          class="app-frontmatter"
          data-open={(mounted() && frontmatterOpen()) || undefined}
          inert={frontmatterOpen() ? undefined : true}
          aria-hidden={frontmatterOpen() ? undefined : true}
        >
          <Show when={vault.activeNote()}>
            {(note) => (
              <RightPane label="Frontmatter">
                <Show
                  when={note().yaml}
                  fallback={
                    <p class="m-0 px-3 font-sans text-caption text-fg-tertiary">No fields yet.</p>
                  }
                >
                  {(yaml) => (
                    <pre class="m-0 px-3 pb-3 font-mono text-[12px] leading-relaxed text-fg-secondary whitespace-pre-wrap">
                      {yaml()}
                    </pre>
                  )}
                </Show>
                <NoteOriginView origin={demoOrigin(note())} />
              </RightPane>
            )}
          </Show>
        </div>

        <Show when={overlayOpen()}>
          <button
            type="button"
            class="app-scrim"
            tabIndex={-1}
            aria-hidden="true"
            onClick={closeDrawers}
          />
        </Show>
      </div>

      <Show when={menu()}>
        {(m) => (
          <ContextMenu
            x={m().x}
            y={m().y}
            items={accessLevelItems(m().key, m().kind, vault.rules(), (access) =>
              vault.setAccess(m().key, m().kind, access),
            )}
            onClose={closeMenu}
          />
        )}
      </Show>
    </section>
  );
}

function DemoTopBar(props: {
  readonly vault: DemoVault;
  readonly frontmatterOpen: boolean;
  readonly explorerId: string;
}) {
  const v = props.vault;
  const label = (id: string) =>
    displayNameFromPath(v.noteById(id)?.path ?? null) ?? "Untitled note";
  return (
    // A div, not a header: inside the page it would read as a second banner.
    <div class="app-topbar">
      <div class="app-topbar__brand" data-explorer={v.explorerOpen() ? "open" : "closed"}>
        <span class="app-topbar__wordmark">
          <BrandLockup size="sm" />
        </span>
        <button
          type="button"
          class={BAR_BUTTON}
          onClick={() => v.toggleExplorer()}
          aria-label={v.explorerOpen() ? "Hide explorer" : "Show explorer"}
          aria-expanded={v.explorerOpen()}
          aria-controls={props.explorerId}
        >
          <span
            aria-hidden="true"
            class={`${v.explorerOpen() ? "i-iconoir-fast-arrow-left" : "i-iconoir-fast-arrow-right"} icon-md`}
          />
        </button>
      </div>

      <div class="app-topbar__tabs">
        <NoteTabsView
          ids={v.tabs()}
          activeId={v.active()}
          label={label}
          onClose={(id) => v.closeNoteTab(id)}
          onSelect={(id) => v.openNote(id)}
        />
      </div>

      <div class="app-topbar__end">
        {/* The palette's box, for the look: the demo has no palette. */}
        <span class="topbar-cmdk cursor-default" aria-hidden="true">
          <span class="i-iconoir-search icon-sm" />
          <span class="topbar-cmdk__label">Search or run a command</span>
          <kbd>{displayCombo("Mod+k")}</kbd>
        </span>
        <Show when={v.pending() > 0}>
          <button
            type="button"
            class="topbar-chip topbar-chip--accent border-none cursor-pointer focus-ring"
            onClick={() => {
              const p = v.proposal();
              if (p) v.openNote(p.noteId);
            }}
          >
            <span aria-hidden="true" class="topbar-chip__dot" />
            {v.pending()} to review
          </button>
        </Show>
        <Show when={v.activeNote()}>
          <button
            type="button"
            class={BAR_BUTTON}
            onClick={() => v.toggleFrontmatter()}
            aria-label={props.frontmatterOpen ? "Hide frontmatter" : "Show frontmatter"}
            aria-expanded={props.frontmatterOpen}
          >
            <span
              aria-hidden="true"
              class={`${props.frontmatterOpen ? "i-iconoir-fast-arrow-right" : "i-iconoir-fast-arrow-left"} icon-md`}
            />
          </button>
        </Show>
      </div>
    </div>
  );
}

function DemoTreeNode(props: {
  readonly node: TreeNode;
  readonly depth: number;
  readonly vault: DemoVault;
  readonly onOpenNote: (id: string) => void;
  readonly onMenu: (e: MouseEvent | KeyboardEvent, key: string, kind: RuleKind) => void;
}): JSX.Element {
  const v = props.vault;
  return (
    <Switch>
      <Match when={props.node.kind === "folder" && props.node}>
        {(folder) => (
          <FolderGroup
            name={folder().name}
            depth={props.depth}
            open={v.isOpen(folder().path)}
            onToggle={() => v.toggleFolder(folder().path)}
            onContextMenu={(e) => props.onMenu(e, folder().path, "folder")}
            onKeyDown={(e) => {
              if (isMenuKey(e)) props.onMenu(e, folder().path, "folder");
            }}
            mark={v.markFor(folder().path, "folder")}
            hasMenu
          >
            <Key each={folder().children} by={treeNodeKey}>
              {(child) => <DemoTreeNode {...props} node={child()} depth={props.depth + 1} />}
            </Key>
          </FolderGroup>
        )}
      </Match>
      <Match when={props.node.kind === "note" && props.node}>
        {(leaf) => {
          const key = () => leaf().path ?? leaf().note_id;
          const mark = () => v.markFor(key(), "file");
          return (
            <NoteRow
              active={v.active() === leaf().note_id}
              depth={props.depth}
              onClick={() => props.onOpenNote(leaf().note_id)}
              onContextMenu={(e: MouseEvent) => props.onMenu(e, key(), "file")}
              onKeyDown={(e: KeyboardEvent) => {
                if (isMenuKey(e)) props.onMenu(e, key(), "file");
              }}
              aria-haspopup="menu"
            >
              <AccessIcon
                kind="note"
                level={mark()?.level}
                inherited={mark()?.inherited}
                title={mark()?.label}
                class="icon-md tree-row__icon"
              />
              <span class="flex-1 leading-none">{leaf().name}</span>
              <AccessLabel mark={mark()} />
            </NoteRow>
          );
        }}
      </Match>
    </Switch>
  );
}

function DemoNotePage(props: { readonly note: DemoNote; readonly vault: DemoVault }) {
  const v = props.vault;
  const folder = () => props.note.path.split("/").slice(0, -1).join(" / ");
  const proposal = () => {
    const p = v.proposal();
    return p && p.noteId === props.note.id ? p : null;
  };
  return (
    <div class="flex flex-col h-full min-h-0">
      <EditorHeader
        toolbar={
          // A picture of the toolbar: the demo has no editor to drive.
          <div class="flex items-center gap-0.5" inert aria-hidden="true">
            <For each={TOOLBAR}>
              {(group, i) => (
                <>
                  <Show when={i() > 0}>
                    <ToolbarSep />
                  </Show>
                  <For each={group}>
                    {(tool) => (
                      <span class={toolbarButton()}>
                        <ToolButtonFace icon={tool.icon} glyph={tool.glyph} />
                      </span>
                    )}
                  </For>
                </>
              )}
            </For>
          </div>
        }
      />
      <DocumentScroll>
        <PaperSheet>
          <div class={NOTE_META_LINE}>
            <span>{folder()}</span>
            <AccessLineView mark={v.markFor(props.note.path, "file")} />
          </div>
          <div class={`mb-6 ${NOTE_TITLE_TYPE}`}>{displayNameFromPath(props.note.path)}</div>
          <Show when={proposal()}>
            {(p) => (
              <div class="mb-8">
                <ProposalPanelView
                  agent={p().agent}
                  model={p().model}
                  when={p().when}
                  summary={p().summary}
                  before={v.proposalBefore(p())}
                  after={p().after}
                  canAccept
                  onAccept={() => v.acceptProposal()}
                  onDiscard={() => v.discardProposal()}
                />
              </div>
            )}
          </Show>
          <DocumentSurface>
            <div class="superstow-editor">
              <div class="ProseMirror">
                <For each={props.note.body}>{(block) => <DemoBlockView block={block} />}</For>
              </div>
            </div>
          </DocumentSurface>
        </PaperSheet>
      </DocumentScroll>
    </div>
  );
}

/** A body block, as the editor's own markup, so the editor's CSS styles it. */
function DemoBlockView(props: { readonly block: DemoBlock }) {
  const b = props.block;
  switch (b.kind) {
    case "p":
      return <p>{b.text}</p>;
    case "h2":
      return <h2>{b.text}</h2>;
    case "ul":
      return (
        <ul>
          <For each={b.items}>
            {(item) => (
              <li>
                <p>{item}</p>
              </li>
            )}
          </For>
        </ul>
      );
    case "tasks":
      return (
        <ul>
          <For each={b.items}>
            {(item) => (
              <li class="mv-task" data-checked={item.done ? "true" : "false"}>
                <span class="mv-task-box" aria-hidden="true" />
                <div class="mv-task-body">
                  <p>
                    <span class="sr-only">{item.done ? "Done: " : "To do: "}</span>
                    {item.text}
                  </p>
                </div>
              </li>
            )}
          </For>
        </ul>
      );
  }
}

function EmptyPage() {
  return (
    <div class="h-full flex items-center justify-center px-6">
      <p class="m-0 font-sans text-ui text-fg-tertiary">Open a note from the explorer.</p>
    </div>
  );
}
