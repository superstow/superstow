/**
 * Settings, Locking: the tab keeps the timer itself, so a choice is saved as
 * a per-browser preference.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdleLockCard } from "@/components/account/IdleLockCard";
import { getIdleLockMinutes } from "@/lib/theme";
import { chooseOption } from "../../../support/select";

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => localStorage.clear());

describe("IdleLockCard", () => {
  it("saves the choice as a preference", async () => {
    render(() => <IdleLockCard />);
    await waitFor(() => expect(screen.getByTestId("idle-lock-period")).toBeInTheDocument());

    await chooseOption("idle-lock-period", "After 5 minutes");

    await waitFor(() => expect(getIdleLockMinutes()).toBe(5));
  });

  it("says never keeps the vault open until you lock it", async () => {
    render(() => <IdleLockCard />);
    await waitFor(() => expect(screen.getByTestId("idle-lock-period")).toBeInTheDocument());
    await chooseOption("idle-lock-period", "Never");
    await waitFor(() =>
      expect(screen.getByText(/until you lock it\s+yourself/)).toBeInTheDocument(),
    );
  });
});
