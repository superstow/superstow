import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FILTER_STATE,
  FilterBar,
  type FilterState,
} from "@/components/reviewing/FilterBar";

const sources = [
  { id: "pair-001", label: "Claude Code" },
  { id: "pair-002", label: "Cursor" },
];

describe("FilterBar", () => {
  it("renders nothing when open=false", () => {
    render(() => (
      <FilterBar open={false} sources={sources} state={DEFAULT_FILTER_STATE} onChange={() => {}} />
    ));
    expect(screen.queryByTestId("filter-bar")).not.toBeInTheDocument();
  });

  it("emits onChange when a source chip is toggled", () => {
    const onChange = vi.fn<(next: FilterState) => void>();
    render(() => (
      <FilterBar open sources={sources} state={DEFAULT_FILTER_STATE} onChange={onChange} />
    ));
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(onChange).toHaveBeenCalledOnce();
    const next = onChange.mock.calls[0]?.[0];
    expect(next?.sources.has("pair-001")).toBe(true);
  });

  it("toggles a previously-pressed source chip back off", () => {
    const onChange = vi.fn<(next: FilterState) => void>();
    const initial: FilterState = {
      ...DEFAULT_FILTER_STATE,
      sources: new Set(["pair-001"]),
    };
    render(() => <FilterBar open sources={sources} state={initial} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    const next = onChange.mock.calls[0]?.[0];
    expect(next?.sources.has("pair-001")).toBe(false);
  });

  it("emits onChange with the chosen sort value", () => {
    const onChange = vi.fn<(next: FilterState) => void>();
    render(() => (
      <FilterBar open sources={sources} state={DEFAULT_FILTER_STATE} onChange={onChange} />
    ));
    // Sort chips render as radios inside a radiogroup.
    fireEvent.click(screen.getByRole("radio", { name: /By source/ }));
    const next = onChange.mock.calls[0]?.[0];
    expect(next?.sort).toBe("by_source");
  });

  it("sort chips render as a real radiogroup with one checked input", () => {
    render(() => (
      <FilterBar
        open
        sources={sources}
        state={{ ...DEFAULT_FILTER_STATE, sort: "oldest" }}
        onChange={() => {}}
      />
    ));
    const group = screen.getByRole("radiogroup");
    expect(group).toBeInTheDocument();
    const oldest = within(group).getByRole("radio", { name: /Oldest first/ }) as HTMLInputElement;
    expect(oldest.checked).toBe(true);
    const newest = within(group).getByRole("radio", { name: /Newest first/ }) as HTMLInputElement;
    expect(newest.checked).toBe(false);
  });

  it("clear button resets to the default state", () => {
    const onChange = vi.fn<(next: FilterState) => void>();
    const initial: FilterState = {
      sources: new Set(["pair-001"]),
      badges: new Set(["new"]),
      sort: "oldest",
    };
    render(() => <FilterBar open sources={sources} state={initial} onChange={onChange} />);
    fireEvent.click(screen.getByTestId("filter-clear"));
    expect(onChange).toHaveBeenCalledWith(DEFAULT_FILTER_STATE);
  });
});
