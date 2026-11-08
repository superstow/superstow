/**
 * The public pages' theme switch: it flips between light and dark, keeps the
 * choice in the same preference the app's Settings use, and says what it
 * will switch to.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { ThemeToggle } from "@/components/site/ThemeToggle";
import { getThemePreference } from "@/lib/theme";

afterEach(() => {
  delete document.documentElement.dataset.theme;
  localStorage.clear();
});

describe("ThemeToggle", () => {
  it("switches dark to light and back, storing the app's own preference", async () => {
    document.documentElement.dataset.theme = "superstow-dark";
    render(() => <ThemeToggle />);
    fireEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    expect(document.documentElement.dataset.theme).toBe("superstow-light");
    expect(getThemePreference()).toBe("superstow-light");
    // The label follows the page's theme, which it observes a moment later.
    fireEvent.click(await screen.findByRole("button", { name: "Switch to dark theme" }));
    expect(document.documentElement.dataset.theme).toBe("superstow-dark");
    expect(getThemePreference()).toBe("superstow-dark");
  });

  it("follows a theme change made elsewhere, such as the OS", async () => {
    document.documentElement.dataset.theme = "superstow-dark";
    render(() => <ThemeToggle />);
    document.documentElement.dataset.theme = "superstow-light";
    expect(await screen.findByRole("button", { name: "Switch to dark theme" })).toBeInTheDocument();
  });
});
