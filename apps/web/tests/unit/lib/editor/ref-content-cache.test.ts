import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata, NoteSnapshot } from "@/lib/api/types";
import { adForSnapshot, encryptEnvelope } from "@/lib/crypto";
import {
  _resetContentCacheForTests,
  chipStateFromResolution,
  chipTooltipSuffix,
  ensureResolution,
  invalidateNote,
  keyFor,
  OVERSIZED_TOKEN_THRESHOLD,
  type ResolutionState,
  resolutionFor,
  subscribeResolution,
} from "@/lib/editor/ref-content-cache";
import { mergeStructure } from "@/lib/notes/sections";

const CONTENT_KEY = new Uint8Array(32).fill(0x99);

function makeMeta(overrides: Partial<NoteMetadata> = {}): NoteMetadata {
  return {
    note_id: "note-target",
    type: "reference",
    title_ciphertext: "",
    path: "folder/target",
    frontmatter: {},
    structure: null,
    created_at: "2026-05-20T00:00:00Z",
    updated_at: "2026-05-20T00:00:00Z",
    deleted_at: null,
    ...overrides,
  };
}

function encryptBody(noteId: string, snapshotId: string, body: string): string {
  const ad = adForSnapshot(noteId, snapshotId);
  return encryptEnvelope(new TextEncoder().encode(body), CONTENT_KEY, ad);
}

function makeSnapshot(noteId: string, body: string): NoteSnapshot {
  const snapshotId = `snap-${noteId}`;
  return {
    note_id: noteId,
    snapshot_id: snapshotId,
    ciphertext: body.length === 0 ? "" : encryptBody(noteId, snapshotId, body),
    nonce: "",
    associated_data: "",
    op_count: 1,
    created_at: "2026-05-20T00:00:00Z",
  };
}

// Wait until the cache holds a non-loading state for the given key. The
// cache writes happen synchronously inside the async `resolve()` for
// most paths (no awaits before the setState), but the api call is real
// async so we yield a microtask or two before reading.
async function waitForState(
  noteId: string,
  sectionId: string | null,
  predicate: (s: ResolutionState | null) => boolean,
  attempts = 20,
): Promise<ResolutionState | null> {
  for (let i = 0; i < attempts; i++) {
    const s = resolutionFor(noteId, sectionId);
    if (predicate(s)) return s;
    await Promise.resolve();
  }
  return resolutionFor(noteId, sectionId);
}

describe("ref-content-cache", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi.SpyInstance generic gymnastics
  let getSpy: any;

  beforeEach(() => {
    _resetContentCacheForTests();
    getSpy = vi.spyOn(api.notes, "get");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null before any ensureResolution call", () => {
    expect(resolutionFor("note-x", null)).toBeNull();
  });

  it("keyFor composes a stable composite key", () => {
    expect(keyFor("note-a", null)).toBe("note-a#");
    expect(keyFor("note-a", "decision")).toBe("note-a#decision");
  });

  it("marks not_found when meta is null (note not visible to this vault)", async () => {
    ensureResolution({ noteId: "note-x", sectionId: null, meta: null, contentKey: CONTENT_KEY });
    const state = await waitForState("note-x", null, (s) => s?.kind === "not_found");
    expect(state).toEqual({ kind: "not_found" });
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("marks not_found when meta.deleted_at is set (soft-deleted target)", async () => {
    const meta = makeMeta({ deleted_at: "2026-05-20T01:00:00Z" });
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "not_found");
    expect(state).toEqual({ kind: "not_found" });
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("fetches, decrypts, and resolves whole-note content when section_id is null", async () => {
    const body = "# Section\n\nHello world";
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, body));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    expect(state?.kind).toBe("resolved");
    if (state?.kind !== "resolved") throw new Error("unreachable");
    expect(state.content).toBe(body);
    expect(state.oversized).toBe(false);
    expect(state.tokens).toBe(Math.ceil(body.length / 4));
  });

  it("resolves with empty content for a fresh note (empty ciphertext)", async () => {
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, ""));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    expect(state).toEqual({ kind: "resolved", content: "", tokens: 0, oversized: false });
  });

  it("flags oversized=true when the resolved content exceeds the threshold", async () => {
    const body = "x".repeat(OVERSIZED_TOKEN_THRESHOLD * 4 + 4);
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, body));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    expect(state?.kind).toBe("resolved");
    if (state?.kind !== "resolved") throw new Error("unreachable");
    expect(state.oversized).toBe(true);
    expect(state.tokens).toBeGreaterThan(OVERSIZED_TOKEN_THRESHOLD);
  });

  it("extracts the named section when section_id is provided", async () => {
    const body = "# Alpha\n\nA body\n\n# Beta\n\nB body";
    const structure = mergeStructure(null, body);
    const meta = makeMeta({ structure });
    const betaId = structure.sections[1]!.id;
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, body));
    ensureResolution({ noteId: meta.note_id, sectionId: betaId, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, betaId, (s) => s?.kind === "resolved");
    expect(state?.kind).toBe("resolved");
    if (state?.kind !== "resolved") throw new Error("unreachable");
    expect(state.content).toBe("# Beta\n\nB body");
  });

  it("falls back to whole-note content (section_missing) when section_id isn't in the structure", async () => {
    const body = "# Alpha\n\nA body";
    const structure = mergeStructure(null, body);
    const meta = makeMeta({ structure });
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, body));
    ensureResolution({
      noteId: meta.note_id,
      sectionId: "ghost-anchor",
      meta,
      contentKey: CONTENT_KEY,
    });
    const state = await waitForState(meta.note_id, "ghost-anchor", (s) =>
      s?.kind === "section_missing" ? true : false,
    );
    expect(state?.kind).toBe("section_missing");
    if (state?.kind !== "section_missing") throw new Error("unreachable");
    expect(state.content).toBe(body);
  });

  it("marks not_found when api.notes.get raises an ApiErrorResponse with not_found", async () => {
    const meta = makeMeta();
    getSpy.mockRejectedValueOnce(
      new ApiErrorResponse(404, { code: "not_found", message: "vanished" }),
    );
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "not_found");
    expect(state).toEqual({ kind: "not_found" });
  });

  it("marks error on a generic network failure", async () => {
    const meta = makeMeta();
    getSpy.mockRejectedValueOnce(new Error("network down"));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "error");
    expect(state).toEqual({ kind: "error" });
  });

  it("marks error when decryption fails (wrong content key)", async () => {
    const body = "secret body";
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, body));
    // Different key from the one the snapshot was encrypted with.
    const wrongKey = new Uint8Array(32).fill(0x11);
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: wrongKey });
    const state = await waitForState(meta.note_id, null, (s) => s?.kind === "error");
    expect(state).toEqual({ kind: "error" });
  });

  it("ensureResolution is idempotent — repeated calls don't re-fetch", async () => {
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, "body"));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("invalidateNote drops all entries for the noteId (any section)", async () => {
    const body = "# Alpha\n\nA";
    const structure = mergeStructure(null, body);
    const meta = makeMeta({ structure });
    const alphaId = structure.sections[0]!.id;
    getSpy.mockResolvedValue(makeSnapshot(meta.note_id, body));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    ensureResolution({ noteId: meta.note_id, sectionId: alphaId, meta, contentKey: CONTENT_KEY });
    await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    await waitForState(meta.note_id, alphaId, (s) => s?.kind === "resolved");
    invalidateNote(meta.note_id);
    expect(resolutionFor(meta.note_id, null)).toBeNull();
    expect(resolutionFor(meta.note_id, alphaId)).toBeNull();
  });

  it("an in-flight resolve that's invalidated mid-fetch no-ops (generation guard)", async () => {
    // Setup: a snapshot fetch that we control via a deferred promise so
    // we can fire `invalidateNote` while the resolver is paused at the
    // `await api.notes.get`.
    const meta = makeMeta();
    let resolveSnapshot: (s: NoteSnapshot) => void = () => {};
    const snapshotPromise = new Promise<NoteSnapshot>((res) => {
      resolveSnapshot = res;
    });
    getSpy.mockReturnValueOnce(snapshotPromise);

    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    // Cache is in `loading` while the deferred fetch is pending.
    expect(resolutionFor(meta.note_id, null)?.kind).toBe("loading");

    // Invalidate before the fetch settles — clears the entry AND bumps
    // the generation so the in-flight resolver's setState will no-op.
    invalidateNote(meta.note_id);
    expect(resolutionFor(meta.note_id, null)).toBeNull();

    // Settle the original fetch with what would have been a successful
    // body. Without the generation guard, this would overwrite the
    // now-empty cache with the stale-fetched content.
    resolveSnapshot(makeSnapshot(meta.note_id, "stale body"));
    // Give the resolver microtask room to settle.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(resolutionFor(meta.note_id, null)).toBeNull();
  });

  it("a fresh ensureResolution after invalidate re-fetches at the new generation", async () => {
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, "first body"));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    invalidateNote(meta.note_id);
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, "second body"));
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    const state = await waitForState(
      meta.note_id,
      null,
      (s) => s?.kind === "resolved" && s.content === "second body",
    );
    expect(state?.kind).toBe("resolved");
    if (state?.kind !== "resolved") throw new Error("unreachable");
    expect(state.content).toBe("second body");
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it("subscribeResolution fires on state transitions and returns an unsub", async () => {
    const meta = makeMeta();
    getSpy.mockResolvedValueOnce(makeSnapshot(meta.note_id, "body"));
    let count = 0;
    const unsub = subscribeResolution(() => {
      count++;
    });
    ensureResolution({ noteId: meta.note_id, sectionId: null, meta, contentKey: CONTENT_KEY });
    await waitForState(meta.note_id, null, (s) => s?.kind === "resolved");
    // At least one notify for loading, one for resolved.
    expect(count).toBeGreaterThanOrEqual(2);
    unsub();
    invalidateNote(meta.note_id);
    const after = count;
    // After unsub, further notifies shouldn't tick our counter.
    invalidateNote(meta.note_id);
    expect(count).toBe(after);
  });
});

describe("chipStateFromResolution", () => {
  it("returns null when no resolution is known yet", () => {
    expect(chipStateFromResolution(null)).toBeNull();
  });
  it("returns null while loading (default chip styling)", () => {
    expect(chipStateFromResolution({ kind: "loading" })).toBeNull();
  });
  it("returns null for a normal resolved chip", () => {
    expect(
      chipStateFromResolution({ kind: "resolved", content: "x", tokens: 1, oversized: false }),
    ).toBeNull();
  });
  it("returns warning for oversized resolved content", () => {
    expect(
      chipStateFromResolution({
        kind: "resolved",
        content: "x",
        tokens: OVERSIZED_TOKEN_THRESHOLD + 1,
        oversized: true,
      }),
    ).toBe("warning");
  });
  it("returns warning for section_missing", () => {
    expect(chipStateFromResolution({ kind: "section_missing", content: "x", tokens: 1 })).toBe(
      "warning",
    );
  });
  it("returns danger for not_found", () => {
    expect(chipStateFromResolution({ kind: "not_found" })).toBe("danger");
  });
  it("returns danger for error", () => {
    expect(chipStateFromResolution({ kind: "error" })).toBe("danger");
  });
});

describe("chipTooltipSuffix", () => {
  it("empty string for null / loading / clean-resolved", () => {
    expect(chipTooltipSuffix(null)).toBe("");
    expect(chipTooltipSuffix({ kind: "loading" })).toBe(" — loading…");
    expect(chipTooltipSuffix({ kind: "resolved", content: "x", tokens: 1, oversized: false })).toBe(
      "",
    );
  });
  it("explains each error/warning state", () => {
    expect(chipTooltipSuffix({ kind: "not_found" })).toBe(" — note not found");
    expect(chipTooltipSuffix({ kind: "error" })).toBe(" — could not load");
    expect(chipTooltipSuffix({ kind: "section_missing", content: "x", tokens: 1 })).toBe(
      " — section anchor not found (using whole note)",
    );
    expect(
      chipTooltipSuffix({
        kind: "resolved",
        content: "x",
        tokens: 51000,
        oversized: true,
      }),
    ).toMatch(/large.*51,000 tokens/);
  });
});
