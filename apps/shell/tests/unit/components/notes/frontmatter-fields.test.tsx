import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { buildRefOptions, FieldControl } from "@/components/notes/frontmatter-fields";
import type { NoteMetadata } from "@/lib/api/types";
import { ANY_REF, type FrontmatterField } from "@/lib/notes/schemas";
import { chooseOption, selectedLabel, withOpenSelect } from "../../../support/select";

function note(over: Partial<NoteMetadata>): NoteMetadata {
  return {
    note_id: "n1",
    type: "project",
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

  it("appends a chosen id on add", async () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1"]}
        onChange={onChange}
        refOptions={refOptions}
      />
    ));
    // The add control is a search dialog now, not a dropdown: `related`
    // targets any note, so its candidate list is the whole vault.
    fireEvent.click(screen.getByTestId("field-related-add"));
    const picker = await waitFor(() => screen.getByTestId("ref-picker-list"));
    fireEvent.click(within(picker).getByText("a call"));
    expect(onChange).toHaveBeenCalledWith(["p1", "d1"]);
  });

  it("shows already-linked ids as ticked, so one place both links and unlinks", async () => {
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1"]}
        onChange={() => {}}
        refOptions={refOptions}
      />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    await waitFor(() => screen.getByTestId("ref-picker-list"));
    // p1 is linked, p2 is not: both are offered, and the tick is the difference.
    expect(screen.getByTestId("ref-picker-option-p1")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("ref-picker-option-p2")).toHaveAttribute("aria-selected", "false");
  });

  it("filters the picker by typing, which is the point of it", async () => {
    render(() => (
      <FieldControl field={relatedField} value={[]} onChange={() => {}} refOptions={refOptions} />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    const query = await waitFor(() => screen.getByTestId("ref-picker-query"));

    fireEvent.input(query, { target: { value: "beta" } });
    const picker = screen.getByTestId("ref-picker-list");
    expect(within(picker).getByText("beta")).toBeInTheDocument();
    // A dropdown over the whole vault is a scroll; this is a search.
    expect(within(picker).queryByText("alpha")).not.toBeInTheDocument();
  });

  it("unlinks from the picker, without closing it", async () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1", "p2"]}
        onChange={onChange}
        refOptions={refOptions}
      />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    await waitFor(() => screen.getByTestId("ref-picker-list"));

    fireEvent.click(screen.getByTestId("ref-picker-option-p1"));
    expect(onChange).toHaveBeenCalledWith(["p2"]);
    // Linking five notes should not be five trips through the dialog.
    expect(screen.getByTestId("ref-picker-list")).toBeInTheDocument();
  });

  it("stays open across several toggles and closes on Done", async () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl field={relatedField} value={[]} onChange={onChange} refOptions={refOptions} />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    await waitFor(() => screen.getByTestId("ref-picker-list"));

    fireEvent.click(screen.getByTestId("ref-picker-option-p1"));
    expect(screen.getByTestId("ref-picker-list")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("ref-picker-done"));
    await waitFor(() => expect(screen.queryByTestId("ref-picker-list")).toBeNull());
  });

  it("moves real focus through the rows, so a long list scrolls itself", async () => {
    // The highlight used to be an index in a signal. A virtual highlight has to
    // reimplement scrolling-into-view, and when it does not, arrowing in a long
    // list moves a selection the user cannot see -- which reads as the keyboard
    // being broken. Real focus gets that from the browser.
    render(() => (
      <FieldControl field={relatedField} value={[]} onChange={() => {}} refOptions={refOptions} />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    const query = await waitFor(() => screen.getByTestId("ref-picker-query"));

    fireEvent.keyDown(query, { key: "ArrowDown" });
    const first = screen.getByTestId("ref-picker-list").querySelectorAll("button[data-ref-option]");
    expect(document.activeElement).toBe(first[0]);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first[1]);

    // Up from the top returns to the search field rather than trapping focus.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    expect(document.activeElement).toBe(query);
  });

  it("Enter in the search field toggles the top match", async () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl field={relatedField} value={[]} onChange={onChange} refOptions={refOptions} />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    const query = await waitFor(() => screen.getByTestId("ref-picker-query"));

    fireEvent.input(query, { target: { value: "beta" } });
    fireEvent.keyDown(query, { key: "Enter" });
    // Ranking the matches is pointless if Enter does not take the best one.
    expect(onChange).toHaveBeenCalledWith(["p2"]);
  });

  it("says so when there is nothing to link to at all", async () => {
    render(() => (
      <FieldControl field={relatedField} value={[]} onChange={() => {}} refOptions={() => []} />
    ));
    fireEvent.click(screen.getByTestId("field-related-add"));
    await waitFor(() =>
      expect(screen.getByTestId("ref-picker-empty")).toHaveTextContent(/no other notes/i),
    );
  });

  it("bounds the chip list so a heavily linked note cannot push the rail away", () => {
    render(() => (
      <FieldControl
        field={relatedField}
        value={["p1", "p2"]}
        onChange={() => {}}
        refOptions={refOptions}
      />
    ));
    const chips = screen.getByTestId("field-related-chips");
    expect(chips.className).toContain("overflow-y-auto");
    expect(chips.className).toMatch(/max-h-/);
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
  it("renders a select of project notes with a leading unfiled option", async () => {
    render(() => (
      <FieldControl
        field={projectField}
        value={undefined}
        onChange={() => {}}
        refOptions={(t) => (t === "project" ? [{ value: "p1", label: "Alpha" }] : [])}
      />
    ));
    await withOpenSelect("field-project", (list) => {
      expect(
        within(list)
          .getAllByRole("option")
          .map((o) => o.textContent?.trim()),
      ).toEqual(["— unfiled —", "Alpha"]);
    });
  });

  it("surfaces a stored id missing from the options instead of snapping to unfiled", async () => {
    render(() => (
      <FieldControl
        field={projectField}
        value="p-deleted"
        onChange={() => {}}
        refOptions={() => [{ value: "p1", label: "Alpha" }]}
      />
    ));
    // The trigger reflects the stored id (a foreign "(unavailable)" option),
    // not "" -- snapping to unfiled would silently clobber the id.
    expect(selectedLabel("field-project")).toContain("p-deleted");
    await withOpenSelect("field-project", (list) => {
      expect(within(list).getByRole("option", { name: /p-deleted/ })).toBeInTheDocument();
    });
  });

  it("stores the selected note id, and clears to null for unfiled", async () => {
    const onChange = vi.fn();
    render(() => (
      <FieldControl
        field={projectField}
        value="p1"
        onChange={onChange}
        refOptions={() => [{ value: "p1", label: "Alpha" }]}
      />
    ));
    expect(selectedLabel("field-project")).toBe("Alpha");
    await chooseOption("field-project", "— unfiled —");
    expect(onChange).toHaveBeenCalledWith(null);
  });
});
