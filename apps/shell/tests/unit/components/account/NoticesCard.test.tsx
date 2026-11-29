/**
 * Settings, Notices: one switch, saved for this browser.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoticesCard } from "@/components/account/NoticesCard";
import { _resetNoticesForTests, noticesEnabled } from "@/lib/notices/store";
import { getNoticesEnabled } from "@/lib/theme";

beforeEach(() => {
  localStorage.clear();
  _resetNoticesForTests();
});

afterEach(() => localStorage.clear());

describe("NoticesCard", () => {
  it("is on by default, and the switch turns notices off and on", () => {
    render(() => <NoticesCard />);
    const toggle = screen.getByRole("switch", { name: "Show notices" });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(getNoticesEnabled()).toBe(false);
    expect(noticesEnabled()).toBe(false);

    fireEvent.click(toggle);
    expect(getNoticesEnabled()).toBe(true);
  });

  it("says notices never carry anything from a note", () => {
    render(() => <NoticesCard />);
    expect(screen.getByText(/never anything from a note/)).toBeInTheDocument();
  });
});
