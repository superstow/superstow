import { useNavigate } from "@solidjs/router";
import {
  createMemo,
  createResource,
  createSignal,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { Portal } from "solid-js/web";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { Frontmatter } from "@/lib/api/types";
import { diffInline } from "@/lib/diff/inline";
import { composerJsonFromMarkdown } from "@/lib/editor/composer-from-markdown";
import { relativeTime } from "@/lib/format/datetime";
import { applyNormalise } from "@/lib/notes/frontmatter-normalise";
import { validateNote } from "@/lib/notes/frontmatter-validate";
import { createTypeRegistry } from "@/lib/notes/registry";
import { refetchNotes } from "@/lib/notes/store";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { type DecryptedProposal, projectProposals, schemaForProposal } from "./proposal-data";
import { ReviewEditor } from "./ReviewEditor";
import { ReviewFrontmatterRail } from "./ReviewFrontmatterRail";
import { SchemaIssuesChip } from "./SchemaIssuesChip";
import { SuggestionView } from "./SuggestionView";

const SAVE_DEBOUNCE_MS = 1000;
const QUEUE_PATH = "/reviewing";
const editPath = (id: string) => `/reviewing/edit/${id}`;

type Props = {
  proposalId: string;
  /** When set, the surface is in merge mode: the proposal's content is folded
   *  into this existing note, which is edited (not a new note created). */
  mergeInto?: string;
  onUnauthorized?: () => void;
};

/** Merge mode: edit an existing note with the proposal folded in. */
type MergeTarget = {
  readonly targetNoteId: string;
  readonly targetSnapshotId: string;
  readonly targetOpCount: number;
};

type Loaded = {
  readonly kind: "ok";
  readonly item: DecryptedProposal;
  /** Working-copy store key. Namespaced in merge mode so a plain-edit draft and
   *  a merge draft for the same proposal can't collide. */
  readonly wcKey: string;
  readonly initialBody: string;
  /** Seed frontmatter: the working copy's if a draft exists, else the
   *  proposal's proposed frontmatter, else empty. */
  readonly initialFrontmatter: Frontmatter;
  /** True when a durable draft seeded the frontmatter — its values may differ
   *  from the proposal's, so the schema is recomputed client-side, not trusted
   *  from the (stale) server verdict. */
  readonly draftLoaded: boolean;
  /** The body the suggestion-mark diff is computed against. For an edit this is
   *  the target note's current body; for a merge it's the existing note's body
   *  (so the folded-in proposal shows as additions). Null = no diff available. */
  readonly targetBody: string | null;
  /** Present in merge mode only. */
  readonly merge?: MergeTarget;
  readonly index: number; // 0-based position in the pending queue
  readonly total: number;
  readonly prevId: string | null;
  readonly nextId: string | null;
};
type LoadFail =
  | { readonly kind: "not_found" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "merge_unreadable" }
  | { readonly kind: "network" }
  | { readonly kind: "unauthorized" };
type LoadState = Loaded | LoadFail;

type LoadArgs = { proposalId: string; mergeInto?: string };

async function loadForReview(args: LoadArgs): Promise<LoadState> {
  const { proposalId, mergeInto } = args;
  if (!transport.isUnlocked()) return { kind: "unauthorized" };
  let items: ReadonlyArray<DecryptedProposal>;
  try {
    const [proposals, pairings] = await Promise.all([
      transport.proposals.list("pending"),
      transport.pairings.list(),
    ]);
    items = await projectProposals(proposals, pairings);
  } catch (err) {
    if (err instanceof ApiErrorResponse && err.code === "not_authenticated") {
      return { kind: "unauthorized" };
    }
    return { kind: "network" };
  }
  const index = items.findIndex((p) => p.proposal.proposal_id === proposalId);
  const item = index === -1 ? undefined : items[index];
  if (!item) return { kind: "not_found" };
  if (item.body === null) return { kind: "unreadable" };
  // A working copy, if present, takes precedence over the freshly-folded body —
  // that is the whole point of durable review drafts. Namespace the key in
  // merge mode so a plain-edit draft for the same proposal can't seed (and then
  // overwrite) the merge, or vice versa.
  const wcKey = mergeInto !== undefined ? `${proposalId}::merge:${mergeInto}` : proposalId;
  const wc = await transport.drafts.load(wcKey);
  const initialFrontmatter = (wc?.frontmatter ?? item.proposal.frontmatter ?? {}) as Frontmatter;
  const draftLoaded = wc !== null;
  const position = {
    index,
    total: items.length,
    prevId: items[index - 1]?.proposal.proposal_id ?? null,
    nextId: items[index + 1]?.proposal.proposal_id ?? null,
  };

  if (mergeInto !== undefined) {
    const base = await loadSnapshot(mergeInto);
    if (!base) return { kind: "merge_unreadable" };
    return {
      kind: "ok",
      item,
      wcKey,
      // Fold the proposal in after the existing body; the user edits from there.
      initialBody: wc?.body ?? `${base.body}\n\n${item.body}`,
      initialFrontmatter,
      draftLoaded,
      targetBody: base.body,
      merge: {
        targetNoteId: mergeInto,
        targetSnapshotId: base.snapshotId,
        targetOpCount: base.opCount,
      },
      ...position,
    };
  }

  return {
    kind: "ok",
    item,
    wcKey,
    initialBody: wc?.body ?? item.body,
    initialFrontmatter,
    draftLoaded,
    targetBody: await loadSnapshot(item.proposal.target_note_id).then((s) => s?.body ?? null),
    ...position,
  };
}

/**
 * Decrypt a note's current snapshot (body + id + op_count). Returns null for a
 * null id or when the note can't be loaded/decrypted. Used both for the edit
 * diff base (body only) and merge mode (needs the snapshot id + op_count to
 * write the edit).
 */
async function loadSnapshot(
  noteId: string | null,
): Promise<{ body: string; snapshotId: string; opCount: number } | null> {
  if (noteId === null) return null;
  try {
    // The transport owns the key + AD and guards the note-id substitution; any
    // failure (locked / not-found / decrypt) collapses to null, as before.
    const { body, snapshotId, opCount } = await transport.notes.readBody(noteId);
    return { body, snapshotId, opCount };
  } catch {
    return null;
  }
}

export function ReviewEditorPanel(props: Props) {
  onMount(() => {
    if (!transport.isUnlocked()) props.onUnauthorized?.();
  });

  const [state] = createResource(
    () => ({ proposalId: props.proposalId, mergeInto: props.mergeInto }),
    loadForReview,
  );

  return (
    <Switch>
      <Match when={state.loading}>
        <p class="font-sans text-caption text-fg-tertiary p-8">Loading…</p>
      </Match>
      <Match when={state()?.kind === "ok"}>
        {/* Keyed on the loaded result (a fresh object per load) so prev/next
            remounts the editor and its autosave state cleanly — not relying on
            the loading flash to unmount. */}
        <Show when={state() as Loaded} keyed>
          {(loaded) => (
            <ReviewEditorMounted loaded={loaded} onUnauthorized={props.onUnauthorized} />
          )}
        </Show>
      </Match>
      <Match when={state()?.kind !== "ok"}>
        <ReviewLoadFailure kind={(state() as LoadFail).kind} />
      </Match>
    </Switch>
  );
}

function ReviewLoadFailure(props: { kind: LoadFail["kind"] }) {
  const navigate = useNavigate();
  const copy = () => {
    switch (props.kind) {
      case "not_found":
        return {
          title: "This proposal is no longer pending.",
          body: "It may have already been accepted, discarded, or handled in another tab.",
        };
      case "unreadable":
        return {
          title: "Couldn't decrypt this proposal.",
          body: "The proposal body could not be decrypted, so it can't be edited here.",
        };
      case "merge_unreadable":
        return {
          title: "Couldn't load the note to merge into.",
          body: "The existing note could not be loaded or decrypted, so there's nothing to merge into.",
        };
      case "network":
        return {
          title: "Couldn't load the proposal.",
          body: "Check your connection and try again.",
        };
      case "unauthorized":
        return { title: "Session locked.", body: "Unlock your vault to review proposals." };
    }
  };
  return (
    <div class="mx-auto w-full max-w-2xl px-8 py-12">
      <Card elevation="flat" tone={props.kind === "network" ? "danger" : "default"} padding="md">
        <h2 class="font-serif text-h3 text-fg">{copy().title}</h2>
        <p class="font-sans text-body text-fg-secondary mt-2">{copy().body}</p>
        <Button variant="secondary" size="sm" class="mt-4" onClick={() => navigate(QUEUE_PATH)}>
          Back to queue
        </Button>
      </Card>
    </div>
  );
}

function ReviewEditorMounted(props: { loaded: Loaded; onUnauthorized?: () => void }) {
  const navigate = useNavigate();
  const ui = useWorkspaceUi();
  const proposalId = props.loaded.item.proposal.proposal_id;
  const wcKey = props.loaded.wcKey;

  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // Latest edited markdown — seeded from the working copy / proposal body and
  // updated on every editor change. Accept materialises this; the Changes view
  // diffs it against the target body, so it's a signal (reactive).
  const [body, setBody] = createSignal(props.loaded.initialBody);
  // Frontmatter under review — seeded from the working copy / proposal, persisted
  // alongside the body, and materialised on accept. Mutated by Auto-normalise
  // and the Edit rail; every change re-validates (the schema memo) and persists.
  const [frontmatter, setFrontmatter] = createSignal<Frontmatter>(props.loaded.initialFrontmatter);
  // True once the reviewer has changed the frontmatter, after which the schema
  // is recomputed client-side; before that the authoritative wire verdict shows.
  const [frontmatterEdited, setFrontmatterEdited] = createSignal(props.loaded.draftLoaded);
  // The type under review. Seeded from the proposal and editable, because a
  // proposal can arrive with a type no schema knows -- an agent proposing
  // `type: composer`, say -- and that is a hard violation whose only repair is
  // to change the type. Leaving it read-only left the reviewer with
  // accept-anyway or discard, which is not a remediation path.
  const [noteType, setNoteType] = createSignal<string | null>(
    props.loaded.item.proposal.type ?? null,
  );
  // Where the note would land. Seeded from the proposal and editable: a
  // correct note in the wrong folder is still wrong, and the only moves were
  // accept-where-it-landed or reject and ask the agent again.
  const [notePath, setNotePath] = createSignal<string>(props.loaded.item.proposal.path ?? "");
  // Set once the user has acknowledged unresolved hard schema issues, so a
  // second Accept click goes through. Reset whenever the frontmatter changes.
  const [confirmHard, setConfirmHard] = createSignal(false);
  /** A hard violation is outstanding and not yet acknowledged. */
  const blockedByHard = () => schema()?.schema_status === "hard" && !confirmHard();
  /** A new note being committed as a composer, whose body shape differs. */
  const isNewComposer = () =>
    props.loaded.item.proposal.target_note_id === null && noteType() === "composer";

  // Only new-note proposals carry a type (an edit's type lives on the target
  // note), so only they have frontmatter to edit. Registering with the shell
  // shows the right peel spine + enables the Mod+Shift+\ shortcut, exactly like
  // the note/composer surfaces.
  const hasSchema = () => props.loaded.item.proposal.type !== null;
  onMount(() => {
    if (hasSchema()) ui?.setHasFrontmatter(true);
  });
  onCleanup(() => ui?.setHasFrontmatter(false));

  // Live schema status of the proposed type + (possibly edited) frontmatter.
  // New-note proposals only — an edit's type lives on the target note. Recomputes
  // as the frontmatter signal changes (Auto-normalise/Edit) and as the registry loads.
  const registry = createTypeRegistry();
  const schema = createMemo(() => {
    const proposal = props.loaded.item.proposal;
    const resolver = { schemaFor: registry.schemaFor, refTargets: registry.refTargets };
    // Once edited, recompute client-side over the live frontmatter; until then
    // defer to schemaForProposal (prefers the validated server verdict).
    const live = noteType();
    // Retyping is an edit like any other: once the reviewer has touched either
    // the type or the frontmatter, the verdict is recomputed here rather than
    // left showing the server's, which was about the proposal as sent.
    return frontmatterEdited() || live !== proposal.type
      ? live
        ? validateNote(live, frontmatter(), resolver)
        : undefined
      : schemaForProposal(proposal, resolver);
  });

  // Suggestion-mark diff is only available for edit proposals (a new note has
  // nothing to diff against). Changes view is the default for edits so the user
  // sees what the proposal changes first; new notes open straight in the editor.
  const canDiff = props.loaded.targetBody !== null;
  const [view, setView] = createSignal<"changes" | "result">(canDiff ? "changes" : "result");
  // Only diff while the Changes view is actually showing. The memo depends on
  // body() (every keystroke); gating on view() keeps typing in Result free and
  // recomputes the moment the user flips to Changes (with the latest body).
  const segments = createMemo(() =>
    view() === "changes" && props.loaded.targetBody !== null
      ? diffInline(props.loaded.targetBody, body())
      : [],
  );

  // Debounced, serialised persistence of the review draft. Per the gateway's
  // ordering contract each write awaits the previous one so an older debounce
  // can't clobber a newer save. Best-effort: if IndexedDB is unavailable the
  // draft simply isn't durable across reload, which we don't surface as an error.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saveChain: Promise<void> = Promise.resolve();
  let dirty = false;
  // Set once accept/discard begins. Saving and resolving are mutually
  // exclusive: no new persist may be enqueued after this flips, or it could
  // land after drafts.delete and resurrect a resolved draft.
  let resolving = false;

  // Persist reads the live body + frontmatter signals so any edit path (body
  // typing, Auto-normalise, frontmatter edits) shares one debounced writer.
  function persist(): void {
    if (resolving) return;
    saveChain = saveChain
      .then(() =>
        transport.drafts.save({
          proposalId: wcKey,
          body: body(),
          frontmatter: frontmatter(),
          path: null,
          updatedAt: Date.now(),
        }),
      )
      .catch(() => {
        /* best-effort: degrade to in-session-only when IDB is unavailable */
      });
  }

  function scheduleSave(): void {
    dirty = true;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      dirty = false;
      persist();
    }, SAVE_DEBOUNCE_MS);
  }

  function onBodyChange(markdown: string): void {
    setBody(markdown);
    setError(null);
    scheduleSave();
  }

  // Apply every unambiguous auto-fix the validator offers (clear out-of-enum /
  // empty optionals, shelve unknown fields). The schema memo re-runs off the
  // new frontmatter, so the chip + rail update immediately.
  function onAutoNormalise(): void {
    const current = schema();
    if (!current) return;
    setFrontmatter((f) => applyNormalise(f, current.issues));
    setFrontmatterEdited(true);
    setConfirmHard(false);
    setError(null);
    scheduleSave();
  }

  function onFrontmatterChange(next: Frontmatter): void {
    setFrontmatter(next);
    setFrontmatterEdited(true);
    setConfirmHard(false);
    setError(null);
    scheduleSave();
  }

  /** The rail reports type and frontmatter together: retyping folds fields the
   *  new schema does not declare, so the two always move as one. */
  function onReviewMetaChange(next: { type: string; frontmatter: Frontmatter }): void {
    setNoteType(next.type);
    onFrontmatterChange(next.frontmatter);
  }

  onCleanup(() => {
    // Flush a pending debounce so leaving via prev/next or Back doesn't lose
    // the last keystrokes before the timer fired — unless we're resolving, in
    // which case the working copy is being (or has been) deleted on purpose.
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (dirty && !resolving) persist();
  });

  /**
   * Accept/discard: stop further persists, cancel any pending debounce, drain
   * the in-flight save chain, run the resolve action, then delete the working
   * copy. Draining before delete is what stops a queued save from landing
   * afterwards and resurrecting the resolved draft.
   */
  async function resolveWith(action: () => Promise<unknown>): Promise<void> {
    resolving = true;
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    dirty = false;
    setBusy(true);
    setError(null);
    try {
      await saveChain.catch(() => {});
      await action();
      await transport.drafts.delete(wcKey);
      navigate(QUEUE_PATH);
    } catch (err) {
      // Resolve failed: re-enable saving and let the user retry or keep editing.
      resolving = false;
      setBusy(false);
      throw err;
    }
  }

  const merge = () => props.loaded.merge;

  function onAccept(): void {
    if (!transport.isUnlocked()) {
      props.onUnauthorized?.();
      return;
    }
    // Soft-block: an unresolved HARD schema issue takes one extra confirm. Soft
    // issues never block. Fixing the frontmatter (edit / auto-normalise) resets
    // the acknowledgement. Uses the same schema() the surface shows — the server
    // verdict until edited, the live client recompute afterwards.
    if (schema()?.schema_status === "hard" && !confirmHard()) {
      setConfirmHard(true);
      setError(
        "This note has unresolved schema issues. Fix them above, or click Accept again to accept as-is.",
      );
      return;
    }
    const m = merge();
    const action = m
      ? // Merge: write the folded body as an edit to the existing note, then
        // dismiss the (new-note) proposal — it's been merged, not created.
        async () => {
          // Phase 1: write the merged body to the existing note. A failure here
          // is retryable (nothing committed) and surfaces via resolveWith. The
          // transport seals + PATCHes; the caller keeps the op-count increment.
          await transport.notes.patchBody(m.targetNoteId, {
            body: body(),
            previousSnapshotId: m.targetSnapshotId,
            opCount: m.targetOpCount + 1,
          });
          // Phase 2: the note is merged. Dismiss the now-redundant proposal, but
          // don't let a dismiss failure bubble — re-running the merge would fold
          // the content in twice (and 409 on the stale snapshot). On failure the
          // proposal stays pending in the queue for a manual discard.
          await transport.proposals.dismiss(proposalId).catch(() => {});
          refetchNotes();
        }
      : async () => {
          // Materialise the edited body + frontmatter (the rail's live state,
          // seeded from the proposal's and edited by the reviewer).
          await transport.proposals.accept(props.loaded.item, {
            // A composer's body is a JSON envelope, not markdown. The agent
            // wrote prose, so the envelope is built here rather than storing
            // the markdown verbatim under a type whose surface would then
            // refuse to open it.
            ...(isNewComposer() ? { body: composerJsonFromMarkdown(body()) } : {}),
            frontmatter: frontmatter(),
            // Sent only when the reviewer actually retyped, so an untouched
            // accept still commits exactly what the proposal said.
            ...(noteType() && noteType() !== props.loaded.item.proposal.type
              ? { type: noteType() as string }
              : {}),
            // Sent only when the reviewer actually retargeted, so an untouched
            // accept still files it exactly where the proposal said.
            ...(notePath().trim() !== (props.loaded.item.proposal.path ?? "")
              ? { path: notePath().trim() }
              : {}),
          });
        };
    void resolveWith(action).catch((err) => {
      const conflictMsg = merge()
        ? "The note changed since you opened it. Go back and try the merge again."
        : "This note changed since the proposal was made. Go back to the queue to resolve the conflict.";
      setError(
        err instanceof ApiErrorResponse && err.code === "conflict"
          ? conflictMsg
          : err instanceof ApiErrorResponse
            ? err.message
            : "Couldn't accept the proposal.",
      );
    });
  }

  function onDiscard(): void {
    void resolveWith(() => transport.proposals.dismiss(proposalId)).catch((err) => {
      setError(err instanceof ApiErrorResponse ? err.message : "Couldn't discard the proposal.");
    });
  }

  const badge = () => props.loaded.item.badge;
  const meta = () => (
    <>
      <span class="uppercase tracking-wider text-accent">{badge()}</span>
      <span>from {props.loaded.item.pairingLabel}</span>
      <span>{relativeTime(props.loaded.item.proposal.created_at)}</span>
    </>
  );

  return (
    <div class="flex flex-col h-full min-h-0">
      {/* ── Review ribbon ── */}
      <div class="flex items-center gap-3 px-4 py-2.5 bg-accent-soft-2 border-b border-hairline-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy()}
          onClick={() => navigate(QUEUE_PATH)}
        >
          <span aria-hidden="true" class="i-iconoir-arrow-left icon-sm mr-1.5" />
          Back to queue
        </Button>
        <Show
          when={!merge()}
          fallback={
            <span class="font-mono text-[11.5px] text-fg-tertiary truncate">
              Merging into {merge()?.targetNoteId}
            </span>
          }
        >
          <span class="font-mono text-[11.5px] text-fg-tertiary flex items-center gap-2">
            {props.loaded.index + 1} of {props.loaded.total}
            <span class="inline-flex gap-0.5">
              <button
                type="button"
                aria-label="Previous proposal"
                disabled={props.loaded.prevId === null || busy()}
                onClick={() => props.loaded.prevId && navigate(editPath(props.loaded.prevId))}
                class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
              >
                <span aria-hidden="true" class="i-iconoir-nav-arrow-up icon-sm" />
              </button>
              <button
                type="button"
                aria-label="Next proposal"
                disabled={props.loaded.nextId === null || busy()}
                onClick={() => props.loaded.nextId && navigate(editPath(props.loaded.nextId))}
                class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
              >
                <span aria-hidden="true" class="i-iconoir-nav-arrow-down icon-sm" />
              </button>
            </span>
          </span>
        </Show>
        <SchemaIssuesChip schema={schema()} />
        <span class="flex-1" />
        <Show when={canDiff}>
          <div class="inline-flex border border-hairline-2 rounded-md p-0.5">
            <button
              type="button"
              aria-pressed={view() === "changes"}
              onClick={() => setView("changes")}
              class="font-sans text-[12px] px-2.5 py-1 rounded-sm border-none cursor-pointer bg-transparent text-fg-secondary aria-pressed:bg-accent-soft aria-pressed:text-accent"
            >
              Changes
            </button>
            <button
              type="button"
              aria-pressed={view() === "result"}
              onClick={() => setView("result")}
              class="font-sans text-[12px] px-2.5 py-1 rounded-sm border-none cursor-pointer bg-transparent text-fg-secondary aria-pressed:bg-accent-soft aria-pressed:text-accent"
            >
              Result
            </button>
          </div>
        </Show>
        <Show when={schema()}>
          {(s) => (
            <>
              <Show when={s().issues.some((i) => i.normalise)}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy()}
                  onClick={onAutoNormalise}
                  data-testid="auto-normalise"
                >
                  Auto-normalise
                </Button>
              </Show>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy()}
                aria-pressed={ui?.infoOpen()}
                onClick={() => ui?.toggleInfo()}
                data-testid="edit-frontmatter"
              >
                Edit
              </Button>
            </>
          )}
        </Show>
        <Button variant="ghost" size="sm" disabled={busy()} onClick={() => void onDiscard()}>
          Discard
        </Button>
        {/* A hard violation soft-blocks: accept stays reachable, because the
            reviewer is the authority, but it must not LOOK like an ordinary
            accept. Before this, a hard-flagged proposal showed a primary
            "Accept" indistinguishable from a clean one, and the block only
            appeared after clicking it. */}
        <Button
          variant={blockedByHard() ? "secondary" : "primary"}
          size="sm"
          disabled={busy()}
          onClick={() => void onAccept()}
          title={
            blockedByHard()
              ? "This note has unresolved schema issues. Fix them in the rail, or accept as-is."
              : undefined
          }
          data-blocked={blockedByHard() ? "hard" : undefined}
          data-testid="review-accept"
        >
          <span
            aria-hidden="true"
            class={`icon-sm mr-1.5 ${blockedByHard() ? "i-iconoir-warning-triangle" : "i-iconoir-check"}`}
          />
          {confirmHard() ? "Accept anyway" : "Accept"}
        </Button>
      </div>

      <Show when={error()}>
        <p
          class="font-sans text-caption text-danger px-4 py-2 bg-danger-soft border-b border-hairline-2"
          role="alert"
        >
          {error()}
        </p>
      </Show>

      {/* The frontmatter rail lives in the shell's right peel drawer (the shell
          owns the peel animation + spine), portal'd in like the note/composer
          panes so it stays in this surface's reactive scope. */}
      <Show when={ui?.rightDrawerMount()}>
        {(mount) => (
          <Portal mount={mount()}>
            <Show when={ui?.infoOpen() && hasSchema() && noteType()}>
              {(type) => (
                <ReviewFrontmatterRail
                  type={type()}
                  frontmatter={frontmatter()}
                  path={notePath() === "" ? null : notePath()}
                  issues={schema()?.issues ?? []}
                  onChange={onReviewMetaChange}
                  /* Only a new note has a destination of its own; an edit
                     lands wherever its target already lives. */
                  onPathChange={
                    props.loaded.item.proposal.target_note_id === null
                      ? (next) => {
                          setNotePath(next);
                          scheduleSave();
                        }
                      : undefined
                  }
                  onClose={() => ui?.setInfoOpen(false)}
                />
              )}
            </Show>
          </Portal>
        )}
      </Show>

      {/* The editor stays mounted across the toggle (hidden, not unmounted) so
          switching to Changes and back never loses in-progress edits or editor
          state. The Changes view is a read-only render derived from `body()`. */}
      <div class="flex-1 min-h-0 relative">
        <div class="h-full" classList={{ hidden: view() === "changes" }}>
          <ReviewEditor
            initialBody={props.loaded.initialBody}
            onChange={onBodyChange}
            meta={meta()}
          />
        </div>
        <Show when={view() === "changes"}>
          <SuggestionView segments={segments()} meta={meta()} />
        </Show>
      </div>
    </div>
  );
}
