/**
 * The theme picker.
 *
 * The app hard-set dark at boot and offered no control, because light was an
 * untuned inversion not worth choosing. It is a real ramp now, so the
 * preference decides, and these pin the three things that have to hold: the
 * choice reaches the document, it survives a reload, and "system" means the OS
 * rather than a third palette.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppearanceCard } from "@/components/account/AppearanceCard";
import { applyTheme, getThemePreference, resolveTheme } from "@/lib/theme";

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  localStorage.clear();
});

describe("AppearanceCard — theme", () => {
  it("offers the shipped themes and system", () => {
    render(() => <AppearanceCard />);
    const group = screen.getByRole("radiogroup", { name: "Theme" });
    for (const label of ["System", "Light", "Dark"]) {
      expect(group).toHaveTextContent(label);
    }
  });

  it("applies the chosen theme to the document and remembers it", async () => {
    render(() => <AppearanceCard />);
    const group = screen.getByRole("radiogroup", { name: "Theme" });

    fireEvent.click(within(group).getByText("Light"));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("superstow-light"));
    // Persisted, so the next launch opens in the theme you chose rather than
    // flashing the default and correcting itself.
    expect(getThemePreference()).toBe("superstow-light");

    fireEvent.click(within(group).getByText("Dark"));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe("superstow-dark"));
    expect(getThemePreference()).toBe("superstow-dark");
  });

  it("system resolves to one of the shipped themes, never a third thing", () => {
    applyTheme("system");
    expect(getThemePreference()).toBe("system");
    expect(["superstow-light", "superstow-dark"]).toContain(resolveTheme("system"));
  });
});
