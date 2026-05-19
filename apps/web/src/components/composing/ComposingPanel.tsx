import { createMemo, Match, onMount, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import type { NoteMetadata } from "@/lib/api/types";
import { createNotesStore, enableNotesOnClient } from "@/lib/notes/store";

type ErrorReason = "not_found" | "wrong_type" | "network";

type Props = {
  noteId: string;
};

type View =
  | { kind: "loading" }
  | { kind: "error"; reason: ErrorReason }
  | { kind: "ready"; meta: NoteMetadata };

/**
 * Composing surface — Phase 6.A scaffold. Crumb bar + target-model
 * display read from the composer note's frontmatter; placeholder body
 * until 6.B lands the ProseMirror editor with the ref-node schema.
 *
 * Reads through the shared notes store rather than a per-panel fetch:
 * SSR-safe (the store's source returns null on the server, fetcher
 * never fires) and avoids a redundant `/notes` request immediately
 * after the sidebar's create-then-navigate path.
 */
export function ComposingPanel(props: Props) {
  const store = createNotesStore();

  onMount(() => {
    enableNotesOnClient();
  });

  const view = createMemo<View>(() => {
    const res = store.resource;
    if (res.error) return { kind: "error", reason: "network" };
    // Gate on "do we have what we need?", not "is the resource fetching?".
    // If the target id is already in `allNotes()` we render against it
    // even while a sibling-mutation refetch is in flight; only fall back
    // to the loading state when the target genuinely isn't present yet.
    const meta = store.allNotes().find((n) => n.note_id === props.noteId);
    if (meta) {
      return meta.type === "composer"
        ? { kind: "ready", meta }
        : { kind: "error", reason: "wrong_type" };
    }
    if (res.loading) return { kind: "loading" };
    return { kind: "error", reason: "not_found" };
  });

  const errorReason = createMemo<ErrorReason | null>(() => {
    const v = view();
    return v.kind === "error" ? v.reason : null;
  });

  const targetModel = createMemo<string | null>(() => {
    const v = view();
    if (v.kind !== "ready") return null;
    const raw = v.meta.frontmatter.target_model;
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  });

  const composerName = createMemo<string | null>(() => {
    const v = view();
    if (v.kind !== "ready") return null;
    if (v.meta.path) {
      const tail = v.meta.path.split("/").filter(Boolean).pop();
      if (tail) return tail;
    }
    return `Composer ${v.meta.note_id.slice(-4)}`;
  });

  return (
    <div class="px-8 py-6" data-testid="composing-panel">
      <Switch>
        <Match when={view().kind === "loading"}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>
        <Match when={errorReason() === "not_found"}>
          <p class="font-sans text-caption text-fg-tertiary">Composer not found.</p>
        </Match>
        <Match when={errorReason() === "wrong_type"}>
          <p class="font-sans text-caption text-fg-tertiary">
            This note isn't a composer. Open it from the notes tree instead.
          </p>
        </Match>
        <Match when={errorReason() === "network"}>
          <p class="font-sans text-caption text-danger">Couldn't load this composer.</p>
        </Match>
        <Match when={view().kind === "ready"}>
          <div class="flex items-baseline justify-between mb-4">
            <div class="flex items-center gap-2 font-mono text-caption text-fg-tertiary">
              <span>Composers</span>
              <span aria-hidden="true">/</span>
              <span class="text-fg-secondary" data-testid="composer-crumb-name">
                {composerName()}
              </span>
            </div>
            <span
              class="font-mono text-caption text-fg-tertiary"
              data-testid="composer-target-model"
            >
              {targetModel() === null ? "no target model" : `target: ${targetModel()}`}
            </span>
          </div>
          <Eyebrow>Composing</Eyebrow>
          <h2 class="mt-2 mb-6 font-serif text-h2">{composerName()}</h2>
          <Card>
            <p
              class="font-serif text-body text-fg-tertiary italic"
              data-testid="composer-placeholder"
            >
              Editor lands in Phase 6.B. Type your prompt, or @ to reference a note.
            </p>
          </Card>
        </Match>
      </Switch>
    </div>
  );
}
