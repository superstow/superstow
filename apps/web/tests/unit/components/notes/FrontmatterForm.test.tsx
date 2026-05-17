import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { FrontmatterForm } from "@/components/notes/FrontmatterForm";

describe("FrontmatterForm", () => {
  it("renders the project schema fields and edits status", () => {
    const onChange = vi.fn();
    render(() => (
      <FrontmatterForm
        type="project"
        frontmatter={{ status: "active", owner: "me" }}
        onChange={onChange}
      />
    ));

    const status = screen.getByTestId("field-status") as HTMLSelectElement;
    expect(status.value).toBe("active");
    fireEvent.change(status, { target: { value: "done" } });
    expect(onChange).toHaveBeenCalledWith({
      type: "project",
      frontmatter: { status: "done", owner: "me" },
    });
  });

  it("surfaces orphan-field warnings after a type switch", () => {
    const onChange = vi.fn();
    render(() => (
      <FrontmatterForm
        type="decision"
        frontmatter={{ status: "accepted", url: "https://example.org" }}
        onChange={onChange}
      />
    ));

    // `url` belongs to reference, not decision — orphan warning.
    const warning = screen.getByTestId("orphan-warning");
    expect(warning.textContent).toContain("url");
  });

  it("type switcher fires onChange with the new type and preserves existing frontmatter", () => {
    const onChange = vi.fn();
    render(() => (
      <FrontmatterForm type="capture" frontmatter={{ source: "voice" }} onChange={onChange} />
    ));

    fireEvent.change(screen.getByTestId("type-select"), { target: { value: "reference" } });
    expect(onChange).toHaveBeenCalledWith({
      type: "reference",
      frontmatter: { source: "voice" },
    });
  });
});
