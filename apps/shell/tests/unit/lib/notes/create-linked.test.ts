import { beforeEach, describe, expect, it, vi } from "vitest";

const { createNote } = vi.hoisted(() => ({
  createNote: vi.fn(async (input: { body: string; path: string }) => ({
    note_id: "note_NEW0000000000000",
    path: input.path,
  })),
}));

vi.mock("@/lib/transport", () => ({ transport: { notes: { createNote } } }));

vi.mock("@/lib/notes/store", () => ({ refetchNotes: vi.fn() }));

const { createLinkedNote, LinkedNoteError } = await import("@/lib/notes/create-linked");
const { NAME_HAS_LINK_SYNTAX } = await import("@/lib/notes/links");

describe("createLinkedNote", () => {
  beforeEach(() => {
    createNote.mockClear();
  });

  it("refuses a name links can't reach, whether the link sits in frontmatter or text", async () => {
    // `^` survives link parsing into the target, so a text link can name it.
    const made = createLinkedNote({ target: "Plan^draft" });
    await expect(made).rejects.toBeInstanceOf(LinkedNoteError);
    await expect(made).rejects.toThrow(NAME_HAS_LINK_SYNTAX);
    expect(createNote).not.toHaveBeenCalled();
  });

  it("makes a note at the path a link gives", async () => {
    const made = await createLinkedNote({ target: "work/Plan" });
    // A note the person makes: where no rule covers it, it takes the default level.
    expect(createNote).toHaveBeenCalledWith({ body: "", path: "work/Plan", stampDefault: true });
    expect(made.path).toBe("work/Plan");
  });
});
