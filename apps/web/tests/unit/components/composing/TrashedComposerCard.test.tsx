import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TrashedComposerCard } from "@/components/composing/TrashedComposerCard";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { transport } from "@/lib/transport";

function makeMeta(overrides: Partial<NoteMetadata> = {}): NoteMetadata {
  return {
    note_id: "composer-trashed",
    type: "composer",
    title_ciphertext: "",
    path: null,
    frontmatter: {},
    structure: null,
    created_at: "2026-05-19T00:00:00Z",
    updated_at: "2026-05-19T00:00:00Z",
    deleted_at: "2026-05-19T01:00:00Z",
    ...overrides,
  };
}

describe("TrashedComposerCard", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi spy generics
  let restoreSpy: any;

  beforeEach(() => {
    restoreSpy = vi
      .spyOn(transport.notes, "restore")
      .mockResolvedValue(makeMeta({ deleted_at: null }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the trashed eyebrow, name, and copy", () => {
    render(() => <TrashedComposerCard meta={makeMeta({ path: "prompts/old" })} />);
    expect(screen.getByText("Trashed")).toBeInTheDocument();
    // The name appears in both the crumb and the h2.
    expect(screen.getAllByText("old")).toHaveLength(2);
    expect(screen.getByText(/This composer is in the trash/)).toBeInTheDocument();
  });

  it("falls back to 'Composer XXXX' when path is null", () => {
    render(() => <TrashedComposerCard meta={makeMeta({ note_id: "composer-abcd1234" })} />);
    expect(screen.getAllByText("Composer 1234").length).toBeGreaterThan(0);
  });

  it("clicking Restore calls transport.notes.restore with the note id", async () => {
    render(() => <TrashedComposerCard meta={makeMeta()} />);
    fireEvent.click(screen.getByTestId("trashed-composer-restore"));
    await waitFor(() => expect(restoreSpy).toHaveBeenCalledWith("composer-trashed"));
  });

  it("shows 'Restoring…' while the API is in flight and re-enables on completion", async () => {
    let resolveRestore: ((value: NoteMetadata) => void) | undefined;
    restoreSpy.mockImplementationOnce(
      () =>
        new Promise<NoteMetadata>((res) => {
          resolveRestore = res;
        }),
    );
    render(() => <TrashedComposerCard meta={makeMeta()} />);
    const button = screen.getByTestId("trashed-composer-restore") as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(button.textContent).toContain("Restoring"));
    expect(button.disabled).toBe(true);
    resolveRestore?.(makeMeta({ deleted_at: null }));
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("does not fire a second restore on double-click while the first is in flight", async () => {
    let resolveRestore: ((value: NoteMetadata) => void) | undefined;
    restoreSpy.mockImplementationOnce(
      () =>
        new Promise<NoteMetadata>((res) => {
          resolveRestore = res;
        }),
    );
    render(() => <TrashedComposerCard meta={makeMeta()} />);
    const button = screen.getByTestId("trashed-composer-restore");
    fireEvent.click(button);
    fireEvent.click(button);
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    resolveRestore?.(makeMeta({ deleted_at: null }));
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });

  it("surfaces an API error inline if restore fails", async () => {
    restoreSpy.mockRejectedValueOnce(
      new ApiErrorResponse(404, { code: "not_found", message: "note vanished" }),
    );
    render(() => <TrashedComposerCard meta={makeMeta()} />);
    fireEvent.click(screen.getByTestId("trashed-composer-restore"));
    await waitFor(() =>
      expect(screen.getByTestId("trashed-composer-error")).toHaveTextContent("note vanished"),
    );
  });
});
