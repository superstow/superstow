import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { ConflictDialog } from "@/components/reviewing/ConflictDialog";

describe("ConflictDialog", () => {
  it("renders nothing when open is false", () => {
    render(() => (
      <ConflictDialog
        open={false}
        onEditFirst={() => {}}
        onDiscard={() => {}}
        onCancel={() => {}}
      />
    ));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders the title when open", () => {
    render(() => (
      <ConflictDialog open onEditFirst={() => {}} onDiscard={() => {}} onCancel={() => {}} />
    ));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Target note changed")).toBeInTheDocument();
  });

  it("fires onEditFirst / onDiscard / onCancel from the corresponding buttons", () => {
    const onEditFirst = vi.fn();
    const onDiscard = vi.fn();
    const onCancel = vi.fn();
    render(() => (
      <ConflictDialog open onEditFirst={onEditFirst} onDiscard={onDiscard} onCancel={onCancel} />
    ));
    fireEvent.click(screen.getByRole("button", { name: /^Edit first$/ }));
    expect(onEditFirst).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
    expect(onDiscard).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
