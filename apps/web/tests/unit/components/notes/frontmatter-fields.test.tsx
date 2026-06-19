import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { buildRefOptions, FieldControl } from "@/components/notes/frontmatter-fields";
import type { NoteMetadata } from "@/lib/api/types";
import { ANY_REF, type FrontmatterField } from "@/lib/notes/schemas";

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

  it("ANY_REF resolves to every content note, excluding system types and deleted", () => {
    const resolver = buildRefOptions([
      note({ note_id: "p1", path: "projects/alpha" }),
      note({ note_id: "c1", type: "capture", path: "a thought" }),
      note({ note_id: "s1", type: "note-type", path: "meeting" }), // system type
      note({ note_id: "s2", type: "composer", path: "draft" }), // system type
      note({ note_id: "g1", type: "capture", path: "gone", deleted_at: "2026-02-01T00:00:00Z" }),
    ]);
    expect(resolver(ANY_REF).map((o) => o.value)).toEqual(["p1", "c1"]);
  });
});

const relatedField: FrontmatterField = {
  key: "related",
  label: "related",
  kind: "ref",
  refType: ANY_REF,
  multi: true,
};

describe("FieldControl — multi-ref", () => {
  const refOptions = buildRefOptions([
    note({ note_id: "p1", path: "projects/alpha" }),
    note({ note_id: "p2", path: "projects/beta" }),
    note({ note_id: "d1", type: "decision", path: "a call" }),
  ]);

  it("renders a chip per selected id with its display label", () => {
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1", "d1"]}
        onChange={() => {}}
        refOptions={refOptions}
      />
    ));
    const chips = screen.getAllByTestId("field-related-chip");
    expect(chips).toHaveLength(2);
    expect(chips[0]).toHaveTextContent("alpha");
    expect(chips[1]).toHaveTextContent("a call");
  });

  it("marks an unknown stored id as unavailable rather than dropping it", () => {
    render(() => (
      <FieldControl
        field={relatedField}
        value={["ghost"]}
        onChange={() => {}}
        refOptions={refOptions}
      />
    ));
    expect(screen.getByTestId("field-related-chip")).toHaveTextContent("ghost (unavailable)");
  });

  it("appends a chosen id on add", () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1"]}
        onChange={onChange}
        refOptions={refOptions}
      />
    ));
    const add = screen.getByTestId("field-related-add") as HTMLSelectElement;
    add.value = "d1";
    add.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith(["p1", "d1"]);
  });

  it("omits already-selected ids from the add options", () => {
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1"]}
        onChange={() => {}}
        refOptions={refOptions}
      />
    ));
    const add = screen.getByTestId("field-related-add") as HTMLSelectElement;
    const values = Array.from(add.options, (o) => o.value);
    expect(values).not.toContain("p1");
    expect(values).toContain("p2");
  });

  it("removes an id via its chip remove button", () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1", "p2"]}
        onChange={onChange}
        refOptions={refOptions}
      />
    ));
    screen.getByLabelText("Remove alpha").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onChange).toHaveBeenCalledWith(["p2"]);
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
