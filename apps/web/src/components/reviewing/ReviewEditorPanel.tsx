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
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { adForSnapshot, decryptEnvelope, getContentKey } from "@/lib/crypto";
import { diffInline } from "@/lib/diff/inline";
import { relativeTime } from "@/lib/format/datetime";
import { acceptProposal } from "@/lib/proposals/materialize";
import { deleteWorkingCopy, loadWorkingCopy, saveWorkingCopy } from "@/lib/reviewing/working-copy";
import { type DecryptedProposal, projectProposals } from "./proposal-data";
import { ReviewEditor } from "./ReviewEditor";
import { SuggestionView } from "./SuggestionView";

const SAVE_DEBOUNCE_MS = 1000;
const textDecoder = new TextDecoder();
const QUEUE_PATH = "/reviewing";
const editPath = (id: string) => `/reviewing/edit/${id}`;

type Props = {
  proposalId: string;
  onUnauthorized?: () => void;
};

type Loaded = {
  readonly kind: "ok";
  readonly item: DecryptedProposal;
  readonly initialBody: string;
  /** The target note's current body, for the suggestion-mark diff. Null for
   *  new-note proposals and when the target can't be loaded/decrypted (the
   *  editor still works; the diff is just unavailable). */
  readonly targetBody: string | null;
  readonly index: number; // 0-based position in the pending queue
  readonly total: number;
  readonly prevId: string | null;
  readonly nextId: string | null;
};
type LoadFail =
  | { readonly kind: "not_found" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "network" }
  | { readonly kind: "unauthorized" };
type LoadState = Loaded | LoadFail;

async function loadForReview(proposalId: string): Promise<LoadState> {
  const key = getContentKey();
  if (!key) return { kind: "unauthorized" };
  let items: ReadonlyArray<DecryptedProposal>;
  try {
    const [proposals, pairings] = await Promise.all([
      api.proposals.list("pending"),
      api.pairings.list(),
    ]);
    items = projectProposals(proposals, pairings, key);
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
  // A working copy, if present, takes precedence over the original body —
  // that is the whole point of durable review drafts.
  const wc = await loadWorkingCopy(proposalId);
  return {
    kind: "ok",
    item,
    initialBody: wc?.body ?? item.body,
    targetBody: await loadTargetBody(item.proposal.target_note_id, key),
    index,
    total: items.length,
    prevId: items[index - 1]?.proposal.proposal_id ?? null,
    nextId: items[index + 1]?.proposal.proposal_id ?? null,
  };
}

/**
 * Decrypt the current body of an edit proposal's target note, to diff the
 * proposal against. Returns null for new-note proposals or when the target
 * can't be loaded/decrypted — the editor degrades to no suggestion marks
 * rather than failing the whole surface.
 */
async function loadTargetBody(
  targetNoteId: string | null,
  key: Uint8Array,
): Promise<string | null> {
  if (targetNoteId === null) return null;
  try {
    const snapshot = await api.notes.get(targetNoteId);
    // Guard against a server returning a different note under the requested id;
    // the AD below would otherwise verify against the server-supplied note_id.
    if (snapshot.note_id !== targetNoteId) return null;
    const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
    return textDecoder.decode(decryptEnvelope(snapshot.ciphertext, key, ad));
  } catch {
    return null;
  }
}

export function ReviewEditorPanel(props: Props) {
  onMount(() => {
    if (!getContentKey()) props.onUnauthorized?.();
  });

  const [state] = createResource(() => props.proposalId, loadForReview);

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
  const proposalId = props.loaded.item.proposal.proposal_id;

  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  // Latest edited markdown — seeded from the working copy / proposal body and
  // updated on every editor change. Accept materialises this; the Changes view
  // diffs it against the target body, so it's a signal (reactive).
  const [body, setBody] = createSignal(props.loaded.initialBody);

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

  // Debounced, serialised persistence to the working-copy store. Per the
  // store's contract each write awaits the previous one so an older debounce
  // can't clobber a newer save. Best-effort: if IndexedDB is unavailable the
  // draft simply isn't durable across reload, which we don't surface as an error.
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saveChain: Promise<void> = Promise.resolve();
  let dirty = false;
  // Set once accept/discard begins. Saving and resolving are mutually
  // exclusive: no new persist may be enqueued after this flips, or it could
  // land after deleteWorkingCopy and resurrect a resolved draft.
  let resolving = false;

  function persist(body: string): void {
    if (resolving) return;
    saveChain = saveChain
      .then(() =>
        saveWorkingCopy({ proposalId, body, frontmatter: {}, path: null, updatedAt: Date.now() }),
      )
      .catch(() => {
        /* best-effort: degrade to in-session-only when IDB is unavailable */
      });
  }

  function scheduleSave(body: string): void {
    dirty = true;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      dirty = false;
      persist(body);
    }, SAVE_DEBOUNCE_MS);
  }

  function onBodyChange(markdown: string): void {
    setBody(markdown);
    setError(null);
    scheduleSave(markdown);
  }

  onCleanup(() => {
    // Flush a pending debounce so leaving via prev/next or Back doesn't lose
    // the last keystrokes before the timer fired — unless we're resolving, in
    // which case the working copy is being (or has been) deleted on purpose.
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (dirty && !resolving) persist(body());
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
      await deleteWorkingCopy(proposalId);
      navigate(QUEUE_PATH);
    } catch (err) {
      // Resolve failed: re-enable saving and let the user retry or keep editing.
      resolving = false;
      setBusy(false);
      throw err;
    }
  }

  function onAccept(): void {
    const key = getContentKey();
    if (!key) {
      props.onUnauthorized?.();
      return;
    }
    void resolveWith(async () => {
      await acceptProposal({ ...props.loaded.item, body: body() }, key);
    }).catch((err) => {
      setError(
        err instanceof ApiErrorResponse && err.code === "conflict"
          ? "This note changed since the proposal was made. Go back to the queue to resolve the conflict."
          : err instanceof ApiErrorResponse
            ? err.message
            : "Couldn't accept the proposal.",
      );
    });
  }

  function onDiscard(): void {
    void resolveWith(() => api.proposals.dismiss(proposalId)).catch((err) => {
      setError(err instanceof ApiErrorResponse ? err.message : "Couldn't discard the proposal.");
    });
  }

  const badge = () => props.loaded.item.badge;
  const meta = () => (
    <>
      <span class="uppercase tracking-wider text-accent-text">{badge()}</span>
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
          <span aria-hidden="true" class="i-lucide-arrow-left icon-sm mr-1.5" />
          Back to queue
        </Button>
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
              <span aria-hidden="true" class="i-lucide-chevron-up icon-sm" />
            </button>
            <button
              type="button"
              aria-label="Next proposal"
              disabled={props.loaded.nextId === null || busy()}
              onClick={() => props.loaded.nextId && navigate(editPath(props.loaded.nextId))}
              class="p-1 rounded-sm text-fg-tertiary enabled:hover:text-fg enabled:hover:bg-[rgba(234,236,238,0.05)] disabled:opacity-40 disabled:cursor-not-allowed focus-ring border-none bg-transparent"
            >
              <span aria-hidden="true" class="i-lucide-chevron-down icon-sm" />
            </button>
          </span>
        </span>
        <span class="flex-1" />
        <Show when={canDiff}>
          <div class="inline-flex border border-hairline-2 rounded-md p-0.5">
            <button
              type="button"
              aria-pressed={view() === "changes"}
              onClick={() => setView("changes")}
              class="font-sans text-[12px] px-2.5 py-1 rounded-sm border-none cursor-pointer bg-transparent text-fg-secondary aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
            >
              Changes
            </button>
            <button
              type="button"
              aria-pressed={view() === "result"}
              onClick={() => setView("result")}
              class="font-sans text-[12px] px-2.5 py-1 rounded-sm border-none cursor-pointer bg-transparent text-fg-secondary aria-pressed:bg-accent-soft aria-pressed:text-accent-text"
            >
              Result
            </button>
          </div>
        </Show>
        <Button variant="ghost" size="sm" disabled={busy()} onClick={() => void onDiscard()}>
          Discard
        </Button>
        <Button variant="primary" size="sm" disabled={busy()} onClick={() => void onAccept()}>
          <span aria-hidden="true" class="i-lucide-check icon-sm mr-1.5" />
          Accept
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
