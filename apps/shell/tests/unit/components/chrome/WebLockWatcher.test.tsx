/**
 * The web idle lock, end to end in the component: after the chosen period with
 * no interaction the key is dropped and the user lands on the unlock screen
 * with a return path back to where they were.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebLockWatcher } from "@/components/chrome/WebLockWatcher";
import { sessionStore } from "@/lib/session";
import { applyIdleLockMinutes } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const MINUTE = 60_000;

function mountAt(path: string) {
  const history = createMemoryHistory();
  history.set({ value: path });
  render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={() => <WebLockWatcher />} />
    </MemoryRouter>
  ));
  return history;
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  localStorage.clear();
  await unlockForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  sessionStore.signOut();
  lockForTest();
});

describe("WebLockWatcher", () => {
  it("locks after the period and returns to where the user was", async () => {
    applyIdleLockMinutes(5);
    const history = mountAt("/notes/n1");

    vi.advanceTimersByTime(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);

    // The router navigates in a transition, so let its microtasks run too.
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
    await vi.waitFor(() => expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1"));
    expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1");
  });

  /// Forget this device in another tab locks this one at once, through the rail's
  /// Lock (open editors save first), and with no click here.
  it("locks when another tab forgets this device, as Lock vault does", async () => {
    let heard: (() => void) | undefined;
    const subscribe = vi.spyOn(transport, "onForgottenElsewhere").mockImplementation((l) => {
      heard = l;
      return () => {
        heard = undefined;
      };
    });
    const history = mountAt("/notes/n1");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(transport.isUnlocked()).toBe(true);

    heard?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.isUnlocked()).toBe(false);
    await vi.waitFor(() => expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1"));
    subscribe.mockRestore();
  });

  it("stays open while the user is typing", () => {
    applyIdleLockMinutes(5);
    mountAt("/notes/n1");

    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(4 * MINUTE);
      fireEvent.keyDown(document, { key: "a" });
    }
    expect(transport.isUnlocked()).toBe(true);
  });

  it("never locks when the period is never", () => {
    applyIdleLockMinutes(null);
    mountAt("/notes/n1");
    vi.advanceTimersByTime(24 * 60 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
  });
});
