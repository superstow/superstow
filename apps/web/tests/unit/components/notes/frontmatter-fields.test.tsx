import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { buildRefOptions, FieldControl } from "@/components/notes/frontmatter-fields";
import type { NoteMetadata } from "@/lib/api/types";
import type { FrontmatterField } from "@/lib/notes/schemas";

function note(over: Partial<NoteMetadata>): NoteMetadata {
  return {
    note_id: "n1",
    type: "project",
    title_ciphertext: "",
    path: "projects/alpha",
    frontmatter: {},
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
    ...over,
  };
}

const projectField: FrontmatterField = {
  key: "project",
  label: "project",
  kind: "ref",
  refType: "project",
};

describe("buildRefOptions", () => {
  it("returns live notes of the target type as {value: id, label: name}", () => {
    const resolver = buildRefOptions([
      note({ note_id: "p1", path: "projects/alpha" }),
      note({ note_id: "p2", path: "projects/beta" }),
      note({ note_id: "d1", type: "decision" }), // wrong type
      note({ note_id: "p3", path: "projects/gone", deleted_at: "2026-02-01T00:00:00Z" }), // deleted
    ]);
    const opts = resolver("project");
    expect(opts).toEqual([
      { value: "p1", label: "alpha" },
      { value: "p2", label: "beta" },
    ]);
  });
});

describe("FieldControl — ref picker", () => {
  it("renders a select of project notes with a leading unfiled option", () => {
    render(() => (
      <FieldControl
        field={projectField}
        value={undefined}
        onChange={() => {}}
        refOptions={(t) => (t === "project" ? [{ value: "p1", label: "Alpha" }] : [])}
      />
    ));
    const select = screen.getByTestId("field-project") as HTMLSelectElement;
    const opts = Array.from(select.options).map((o) => ({ value: o.value, text: o.textContent }));
    expect(opts).toEqual([
      { value: "", text: "— unfiled —" },
      { value: "p1", text: "Alpha" },
    ]);
  });

  it("surfaces a stored id missing from the options instead of snapping to unfiled", () => {
    render(() => (
      <FieldControl
        field={projectField}
        value="p-deleted"
        onChange={() => {}}
        refOptions={() => [{ value: "p1", label: "Alpha" }]}
      />
    ));
    const select = screen.getByTestId("field-project") as HTMLSelectElement;
    // The select reflects the stored id (a foreign "(unavailable)" option), not "".
    expect(select.value).toBe("p-deleted");
    expect(Array.from(select.options).map((o) => o.value)).toContain("p-deleted");
  });

  it("stores the selected note id, and clears to null for unfiled", () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl
        field={projectField}
        value="p1"
        onChange={onChange}
        refOptions={() => [{ value: "p1", label: "Alpha" }]}
      />
    ));
    const select = screen.getByTestId("field-project") as HTMLSelectElement;
    expect(select.value).toBe("p1");
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith(null);
  });
});
