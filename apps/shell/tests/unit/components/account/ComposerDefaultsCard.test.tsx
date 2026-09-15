import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComposerDefaultsCard } from "@/components/account/ComposerDefaultsCard";
import {
  _resetProfileDefaultsForTests,
  readProfileDefaults,
  writeProfileDefaults,
} from "@/lib/account/composer-defaults";

describe("ComposerDefaultsCard", () => {
  beforeEach(() => {
    _resetProfileDefaultsForTests();
  });
  afterEach(() => {
    _resetProfileDefaultsForTests();
  });

  it("seeds the fields from the stored defaults (or baseline)", () => {
    writeProfileDefaults({
      wrapperFormat: "markdown",
      contextWindow: 128000,
      tokenBudgetWarnAt: 70,
    });
    render(() => <ComposerDefaultsCard />);
    expect(
      (screen.getByTestId("composer-defaults-wrapper-format") as HTMLSelectElement).value,
    ).toBe("markdown");
    expect((screen.getByTestId("composer-defaults-context-window") as HTMLInputElement).value).toBe(
      "128000",
    );
    expect((screen.getByTestId("composer-defaults-warn-at") as HTMLInputElement).value).toBe("70");
  });

  it("seeds the baseline when nothing is stored", () => {
    render(() => <ComposerDefaultsCard />);
    expect(
      (screen.getByTestId("composer-defaults-wrapper-format") as HTMLSelectElement).value,
    ).toBe("xml");
    expect((screen.getByTestId("composer-defaults-context-window") as HTMLInputElement).value).toBe(
      "200000",
    );
    expect((screen.getByTestId("composer-defaults-warn-at") as HTMLInputElement).value).toBe("80");
  });

  it("persists edited values to localStorage on Save", () => {
    render(() => <ComposerDefaultsCard />);
    fireEvent.change(screen.getByTestId("composer-defaults-wrapper-format"), {
      target: { value: "json" },
    });
    fireEvent.input(screen.getByTestId("composer-defaults-context-window"), {
      target: { value: "128000" },
    });
    fireEvent.input(screen.getByTestId("composer-defaults-warn-at"), { target: { value: "65" } });
    fireEvent.click(screen.getByTestId("composer-defaults-save"));
    expect(readProfileDefaults()).toEqual({
      wrapperFormat: "json",
      contextWindow: 128000,
      tokenBudgetWarnAt: 65,
    });
  });

  it("rejects a non-digit context window without persisting", () => {
    render(() => <ComposerDefaultsCard />);
    fireEvent.input(screen.getByTestId("composer-defaults-context-window"), {
      target: { value: "1e3" },
    });
    fireEvent.click(screen.getByTestId("composer-defaults-save"));
    expect(screen.getByTestId("composer-defaults-error")).toBeInTheDocument();
    expect(
      screen.getByTestId("composer-defaults-context-window").getAttribute("aria-invalid"),
    ).toBe("true");
    // Nothing persisted.
    expect(readProfileDefaults().contextWindow).toBe(200000);
  });

  it("rejects an out-of-range warn-at without persisting", () => {
    render(() => <ComposerDefaultsCard />);
    fireEvent.input(screen.getByTestId("composer-defaults-warn-at"), { target: { value: "40" } });
    fireEvent.click(screen.getByTestId("composer-defaults-save"));
    expect(screen.getByTestId("composer-defaults-error")).toHaveTextContent("Warn-at");
    expect(screen.getByTestId("composer-defaults-warn-at").getAttribute("aria-invalid")).toBe(
      "true",
    );
  });

  it("announces success via a polite live region on Save", () => {
    render(() => <ComposerDefaultsCard />);
    expect(screen.getByTestId("composer-defaults-status").textContent).toBe("");
    fireEvent.click(screen.getByTestId("composer-defaults-save"));
    const status = screen.getByTestId("composer-defaults-status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toContain("saved");
  });

  it("accepts context window 0 (disables the budget)", () => {
    render(() => <ComposerDefaultsCard />);
    fireEvent.input(screen.getByTestId("composer-defaults-context-window"), {
      target: { value: "0" },
    });
    fireEvent.click(screen.getByTestId("composer-defaults-save"));
    expect(readProfileDefaults().contextWindow).toBe(0);
  });
});
