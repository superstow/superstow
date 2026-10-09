/**
 * Settings, Locking, in the web build: the tab keeps the timer itself, so a
 * choice is saved as a preference and nothing is sent to an engine.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IdleLockCard } from "@/components/account/IdleLockCard";
import { getIdleLockMinutes } from "@/lib/theme";
import { install, store } from "../../../support/fake-engine";
import { chooseOption } from "../../../support/select";

beforeEach(() => {
  install();
  localStorage.clear();
});

afterEach(() => localStorage.clear());

describe("IdleLockCard (web build)", () => {
  it("saves the choice without telling an engine", async () => {
    render(() => <IdleLockCard />);
    await waitFor(() => expect(screen.getByTestId("idle-lock-period")).toBeInTheDocument());

    await chooseOption("idle-lock-period", "After 5 minutes");

    await waitFor(() => expect(getIdleLockMinutes()).toBe(5));
    expect(store.idleLockMinutes).toBeUndefined();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("describes never in terms of the tab, not the app", async () => {
    render(() => <IdleLockCard />);
    await waitFor(() => expect(screen.getByTestId("idle-lock-period")).toBeInTheDocument());
    await chooseOption("idle-lock-period", "Never");
    await waitFor(() => expect(screen.getByText(/close or reload the tab/)).toBeInTheDocument());
  });
});
