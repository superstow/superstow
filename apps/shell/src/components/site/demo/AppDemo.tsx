import { Key } from "@solid-primitives/keyed";
import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  Match,
  on,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { accessLevelItems } from "@/components/chrome/access-menu";
import { InstrumentStatusLine } from "@/components/chrome/InstrumentStatusLine";
import { NoteTabsView } from "@/components/chrome/NoteTabsView";
import { NoticesView } from "@/components/chrome/NoticesView";
import { PaletteBoxFace, TopBarView } from "@/components/chrome/TopBarView";
import { AccessLineView } from "@/components/notes/AccessLineView";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { EditorHeader } from "@/components/notes/EditorHeader";
import { NoteOriginView } from "@/components/notes/NoteOriginView";
import { NOTE_META_LINE, NOTE_TITLE_TYPE } from "@/components/notes/note-typography";
import { PaperSheet } from "@/components/notes/PaperSheet";
import { ProposalPanelView } from "@/components/notes/ProposalPanelView";
import {
  TOOLBAR_GROUPS,
  ToolButtonFace,
  ToolbarSep,
  toolbarButton,
} from "@/components/notes/ToolbarParts";
import { AccessIcon, AccessLabel } from "@/components/primitives/AccessIcon";
import { BrandLockup } from "@/components/primitives/BrandLockup";
import { ContextMenu } from "@/components/primitives/ContextMenu";
import { FolderGroup } from "@/components/primitives/FolderGroup";
import { NoteRow } from "@/components/primitives/NoteRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { RuleKind } from "@/lib/api/types";
import { storageReadout } from "@/lib/billing/storage-readout";
import { displayNameFromPath } from "@/lib/notes/display-name";
import type { NoteOrigin } from "@/lib/notes/origin";
import { type TreeNode, treeNodeKey } from "@/lib/notes/tree";
import { bridgeNoticeText } from "@/lib/notices/bridge-notice-text";
import { createNarrowLayout, isMenuKey } from "@/lib/ui/workspace-layout";
import type { DemoBlock, DemoNote } from "./demo-data";
import { createDemoVault, DEMO_NOW, type DemoVault } from "./demo-store";

const MB = 1024 * 1024;

/** The footer's storage figure: a free plan with a little used. */
const DEMO_STORAGE = storageReadout({
  enabled: true,
  limits: true,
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

/** The still toolbar, for the look: the real one's first three groups, up to
 *  four tools of each, so it stays short on a narrow screen. */
const TOOLBAR = TOOLBAR_GROUPS.slice(0, 3).map((group) => group.slice(0, 4));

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
 * agent access from its menu (right-click, long press, or Shift+F10), read
 * the notices, and accept or discard the agent's proposal. Nothing is saved, sent or
 * encrypted: there is no transport, store or key behind it.
 *
 * Pass `vault` to drive it from outside (the landing page moves it through
 * its scenes as the reader scrolls).
 */
export function AppDemo(props: { readonly vault?: DemoVault; readonly class?: string }) {
  const vault = props.vault ?? createDemoVault();
  // As the app starts on a phone: drawers closed. Narrow by the frame's own
  // width, not the window's: on a wide window the frame is a slot on the page,
  // and columns beside the note would squeeze it to a sliver.
  let frame: HTMLElement | undefined;
  const narrow = createNarrowLayout({
    onNarrow: () => {
      vault.closeExplorer();
      if (vault.frontmatterOpen()) vault.toggleFrontmatter();
    },
    frame: () => frame,
  });
  // False until the browser has run this: before then the server's markup
  // shows no drawer open, so a phone never paints the explorer over the page
  // and then slides it away.
  const [mounted, setMounted] = createSignal(false);
  const [menu, setMenu] = createSignal<AccessMenu | null>(null);
  const [noticesOpen, setNoticesOpen] = createSignal(false);
  const explorerId = `demo-explorer-${createUniqueId()}`;
  // Where focus goes back to when the menu closes: the row that opened it.
  let menuOpener: HTMLElement | null = null;

  onMount(() => setMounted(true));

  // As the app does when you go somewhere on a phone: the drawers close, so
  // a new scene shows the page rather than a drawer over it.
  createEffect(
    on(
      vault.scene,
      () => {
        // A menu left open would act on the new scene's rules, and the
        // notices would cover the page it is about.
        setMenu(null);
        setNoticesOpen(false);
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
      ref={frame}
      class={`app-frame app-demo ${props.class ?? ""}`}
      data-explorer={vault.explorerOpen() ? "open" : "closed"}
      data-frontmatter={frontmatterOpen() ? "open" : "closed"}
      data-motion="on"
      data-testid="app-demo"
      aria-label={`Superstow demo: ${vault.owner()}, with sample notes. Nothing you do here is saved.`}
    >
      <DemoTopBar
        vault={vault}
        frontmatterOpen={frontmatterOpen()}
        explorerId={explorerId}
        noticesOpen={noticesOpen()}
        onNoticesOpenChange={setNoticesOpen}
        onOpenNote={openNote}
      />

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
  readonly noticesOpen: boolean;
  readonly onNoticesOpenChange: (open: boolean) => void;
  readonly onOpenNote: (id: string) => void;
}) {
  const v = props.vault;
  const label = (id: string) =>
    displayNameFromPath(v.noteById(id)?.path ?? null) ?? "Untitled note";
  return (
    <TopBarView
      banner={false}
      wordmark={
        <span class="app-topbar__wordmark">
          <BrandLockup size="sm" />
        </span>
      }
      explorer={{
        open: v.explorerOpen(),
        onToggle: () => v.toggleExplorer(),
        controls: props.explorerId,
      }}
      tabs={
        <NoteTabsView
          ids={v.tabs()}
          activeId={v.active()}
          label={label}
          onClose={(id) => v.closeNoteTab(id)}
          onSelect={(id) => v.openNote(id)}
        />
      }
      end={
        <>
          {/* The palette's box, for the look: the demo has no palette. */}
          <span class="topbar-cmdk cursor-default" aria-hidden="true">
            <PaletteBoxFace />
          </span>
          <NoticesView
            notices={v.notices()}
            unread={v.unreadNotices()}
            text={(notice) => bridgeNoticeText(notice, notice.bridge)}
            now={DEMO_NOW}
            line={(line) => {
              const id = line.notice.noteId;
              // The app's notices lead to the queue, its history and
              // Settings, which the demo does not have: one about a note
              // here opens it, as the review chip does, and the rest are
              // for reading.
              return id === undefined ? (
                <div class={line.class}>{line.children}</div>
              ) : (
                <button
                  type="button"
                  class={`${line.class} w-full border-none bg-transparent text-left cursor-pointer focus-ring`}
                  onClick={() => {
                    props.onOpenNote(id);
                    line.close(true);
                  }}
                >
                  {line.children}
                </button>
              );
            }}
            open={props.noticesOpen}
            onOpenChange={(next) => {
              props.onNoticesOpenChange(next);
              if (next) v.readNotices();
            }}
            onClear={() => v.clearNotices()}
          />
          <Show when={v.pending() > 0}>
            {/* The number alone in a narrow frame, as in the app's bar. */}
            <button
              type="button"
              aria-label={`${v.pending()} to review`}
              class="topbar-chip topbar-chip--accent border-none cursor-pointer focus-ring"
              onClick={() => {
                const p = v.proposal();
                if (p) v.openNote(p.noteId);
              }}
            >
              <span aria-hidden="true" class="topbar-chip__dot" />
              <span>
                {v.pending()}
                <span class="topbar-chip__label"> to review</span>
              </span>
            </button>
          </Show>
        </>
      }
      showFrontmatter={v.activeNote() !== null}
      frontmatter={{ open: props.frontmatterOpen, onToggle: () => v.toggleFrontmatter() }}
    />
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
                        <ToolButtonFace
                          icon={tool.icon}
                          glyph={tool.glyph}
                          glyphSize={tool.glyphSize}
                        />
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
