import { render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComposerSurface } from "@/components/composing/ComposerSurface";
import { install } from "@/lib/api/mock/install";
import type { NoteSnapshot } from "@/lib/api/types";
import { bodyToJson, emptyComposerDoc } from "@/lib/editor/composer-serialise";
import { sessionStore } from "@/lib/session";

const KEY = new Uint8Array(32).fill(0x11);

function snapshot(id: string): NoteSnapshot {
  return {
    note_id: "composer-1",
    snapshot_id: id,
    ciphertext: "x",
    nonce: "",
    associated_data: "",
    op_count: 1,
    created_at: "2026-01-01T00:00:00Z",
  };
}

const EMPTY_BODY = bodyToJson({
  description: "",
  references: [],
  instructions: emptyComposerDoc(),
});
const BODY_WITH_REF = bodyToJson({
  description: "",
  references: [{ target_note_id: "note-x", section_id: null, display_label: "x" }],
  instructions: emptyComposerDoc(),
});

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
});

afterEach(() => sessionStore.signOut());

function renderSurface(snap: () => NoteSnapshot, body: () => string) {
  return render(() => (
    <ComposerSurface
      initialSnapshot={snap()}
      initialBody={body()}
      contentKey={KEY}
      wrapperFormat="xml"
      onWrapperFormatChange={() => {}}
      contextWindow={0}
      tokenBudgetWarnAt={80}
    />
  ));
}

describe("ComposerSurface — snapshot re-seed (conflict reload)", () => {
  it("re-seeds the body when the snapshot id changes underneath it", async () => {
    const [snap, setSnap] = createSignal(snapshot("snap-a"));
    const [body, setBody] = createSignal(EMPTY_BODY);
    renderSurface(snap, body);

    await waitFor(() =>
      expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument(),
    );
    expect(screen.queryAllByTestId("ref-row")).toHaveLength(0);

    // Simulate a reload: a fresh server snapshot + a body that now has a ref.
    setBody(BODY_WITH_REF);
    setSnap(snapshot("snap-b"));

    await waitFor(() => expect(screen.getAllByTestId("ref-row")).toHaveLength(1));
  });

  it("ignores a body change when the snapshot id is unchanged (own-save echo)", async () => {
    const [snap] = createSignal(snapshot("snap-a"));
    const [body, setBody] = createSignal(EMPTY_BODY);
    renderSurface(snap, body);

    await waitFor(() =>
      expect(screen.getByTestId("composer-instructions-surface")).toBeInTheDocument(),
    );

    // The body prop changes but the snapshot id does not — must NOT re-seed
    // (this is the echo of our own save; re-seeding would clobber live edits).
    setBody(BODY_WITH_REF);

    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryAllByTestId("ref-row")).toHaveLength(0);
  });
});
