import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { ConflictDialog } from "@/components/reviewing/ConflictDialog";

const sampleDetails = {
  current_head_op_id: "head-12345678",
  changed_paragraphs: [
    { paragraph_id: "para-001", preview: "new intro line" },
    { paragraph_id: "para-002", preview: "rewritten body" },
  ],
};

describe("ConflictDialog", () => {
  it("renders nothing when open is false", () => {
    render(() => (
      <ConflictDialog
        open={false}
        details={sampleDetails}
        onEditFirst={() => {}}
        onDiscard={() => {}}
        onCancel={() => {}}
      />
    ));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders the title + changed paragraphs when open", () => {
    render(() => (
      <ConflictDialog
        open
        details={sampleDetails}
        onEditFirst={() => {}}
        onDiscard={() => {}}
        onCancel={() => {}}
      />
    ));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Target note changed")).toBeInTheDocument();
    const changed = screen.getByTestId("conflict-changed-paragraphs");
    expect(changed).toHaveTextContent("para-001");
    expect(changed).toHaveTextContent("new intro line");
    expect(changed).toHaveTextContent("para-002");
  });

  it("hides the changed-paragraphs block when the list is empty", () => {
    render(() => (
      <ConflictDialog
        open
        details={{ current_head_op_id: "x", changed_paragraphs: [] }}
        onEditFirst={() => {}}
        onDiscard={() => {}}
        onCancel={() => {}}
      />
    ));
    expect(screen.queryByTestId("conflict-changed-paragraphs")).not.toBeInTheDocument();
  });

  it("fires onEditFirst / onDiscard / onCancel from the corresponding buttons", () => {
    const onEditFirst = vi.fn();
    const onDiscard = vi.fn();
    const onCancel = vi.fn();
    render(() => (
      <ConflictDialog
        open
        details={sampleDetails}
        onEditFirst={onEditFirst}
        onDiscard={onDiscard}
        onCancel={onCancel}
      />
    ));
    fireEvent.click(screen.getByRole("button", { name: /^Edit first$/ }));
    expect(onEditFirst).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
    expect(onDiscard).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
