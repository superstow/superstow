import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { SettingRow, SettingsCard } from "@/components/account/SettingsCard";

describe("SettingsCard", () => {
  it("titles the card as an h3 under the page's section h2s", () => {
    render(() => <SettingsCard title="Locking" description="Locks when idle." />);
    expect(screen.getByRole("heading", { level: 3, name: "Locking" })).toBeInTheDocument();
    expect(screen.getByText("Locks when idle.")).toBeInTheDocument();
  });

  it("builds each slot once", () => {
    let built = 0;
    const Probe = () => {
      built++;
      return <span>probe</span>;
    };
    render(() => (
      <SettingsCard title="Plan" description={<Probe />} actions={<Probe />}>
        <Probe />
      </SettingsCard>
    ));
    expect(built).toBe(3);
    expect(screen.getAllByText("probe")).toHaveLength(3);
  });

  it("runs the description under the title row, not beside the actions", () => {
    render(() => (
      <SettingsCard
        title="Plan"
        description="Free, with paid time added in blocks."
        actions={<button type="button">Add time</button>}
      />
    ));
    const description = screen.getByText("Free, with paid time added in blocks.");
    const action = screen.getByRole("button", { name: "Add time" });
    // Beside a button the text wraps short of the card's right edge.
    let row = action.parentElement;
    while (row && !row.contains(screen.getByRole("heading", { level: 3 }))) row = row.parentElement;
    expect(row?.contains(description)).toBe(false);
  });

  it("draws no empty wrappers for slots left out", () => {
    const { container } = render(() => <SettingsCard title="Sessions" />);
    expect(container.querySelector("p")).toBeNull();
    expect(container.querySelector("h3")?.parentElement?.nextElementSibling).toBeNull();
  });
});

describe("SettingRow", () => {
  it("pairs a label with its control", () => {
    render(() => (
      <SettingRow label="Theme">
        <button type="button">System</button>
      </SettingRow>
    ));
    expect(screen.getByText("Theme")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "System" })).toBeInTheDocument();
  });
});
