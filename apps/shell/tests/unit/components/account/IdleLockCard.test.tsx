/**
 * Integration test: Settings → Locking.
 *
 * Two things matter here and neither is the dropdown. First, the period has to
 * be pushed back to Rust on mount: Rust holds it in memory only, so a stored
 * choice that is never re-applied reverts to the default on the next launch,
 * and a user who believes their vault locks after five minutes when it locks
 * after fifteen is wrong about something they chose. Second, "Never" has to
 * actually reach Rust as never rather than as a number.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdleLockCard } from "@/components/account/IdleLockCard";
import { sessionStore } from "@/lib/session";
import { applyIdleLockMinutes, DEFAULT_IDLE_LOCK_MINUTES, getIdleLockMinutes } from "@/lib/theme";
import { install, store } from "../../../support/fake-engine";
import { chooseOption } from "../../../support/select";

vi.hoisted(() => {
  // The card pushes the period to Rust only in the desktop build; the web
  // keeps the timer in the tab and has nothing to push to.
  vi.stubEnv("VITE_DESKTOP", "true");
});

beforeEach(() => {
  sessionStore.signOut();
  install();
  localStorage.clear();
  // This card only ever renders for a vault with a passphrase door, and Rust
  // refuses the command without one.
  store.passphrase = "a real passphrase";
});

afterEach(() => {
  sessionStore.signOut();
  localStorage.clear();
  vi.unstubAllEnvs();
});

describe("IdleLockCard", () => {
  it("re-applies the stored period to Rust on mount", async () => {
    applyIdleLockMinutes(30);
    render(() => <IdleLockCard />);

    await waitFor(() => expect(store.idleLockMinutes).toBe(30));
  });

  it("applies the default when the user has never chosen one", async () => {
    render(() => <IdleLockCard />);
    await waitFor(() => expect(store.idleLockMinutes).toBe(DEFAULT_IDLE_LOCK_MINUTES));
  });

  it("sends never as null, not as a number", async () => {
    render(() => <IdleLockCard />);
    await waitFor(() => expect(screen.getByTestId("idle-lock-period")).toBeInTheDocument());

    await chooseOption("idle-lock-period", "Never");

    await waitFor(() => expect(store.idleLockMinutes).toBeNull());
    expect(getIdleLockMinutes()).toBeNull();
  });

  it("persists only what Rust accepted", async () => {
    applyIdleLockMinutes(15);
    render(() => <IdleLockCard />);
    await waitFor(() => expect(screen.getByTestId("idle-lock-period")).toBeInTheDocument());

    // Rust refuses on a vault with no passphrase door. The stored preference
    // must not move, or the settings page would claim a period the running
    // timer does not have.
    store.passphrase = null;
    await chooseOption("idle-lock-period", "After 1 hour");

    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(getIdleLockMinutes()).toBe(15);
  });
});
