/**
 * Folder names are sealed before they reach the server, so the explorer must not
 * leave them readable in this browser's storage either: the next person on a
 * shared computer needs no passphrase to read `localStorage`.
 */

import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DeleteAccountCard } from "@/components/account/DeleteAccountCard";
import { ForgetDeviceCard } from "@/components/account/ForgetDeviceCard";
import { endSession, signOutOfServer } from "@/lib/session";
import { doubtSession, onSessionDoubted } from "@/lib/session/doubt";
import {
  applyBookmarks,
  applyExpandedFolders,
  applyFontScale,
  applyIdleLockMinutes,
  applyOpenTabs,
  applyTheme,
  forgetSignedInPrefs,
  getBookmarks,
  getExpandedFolders,
  getIdleLockMinutes,
  getOpenTabs,
  getThemePreference,
  isLapseNoticeSeen,
  markLapseNoticeSeen,
} from "@/lib/theme";
import { transport } from "@/lib/transport";
import { SEED_ACCOUNT_ID, seed, store } from "../../support/fake-transport";
import { renderRouted } from "../../support/router";
import { lockForTest, unlockForTest } from "../../support/unlock";

const OPEN = ["Clients/Acme merger", "Health/Therapy"];
const BOOKMARKS = [
  { kind: "folder", folderPath: "Legal/Divorce" },
  { kind: "note", noteId: "n_abc" },
] as const;

function stored(): string {
  return localStorage.getItem("mv-ui") ?? "";
}

function expectNoFolderNames() {
  for (const name of ["Acme", "Therapy", "Divorce", "Health", "Legal", "Clients"]) {
    expect(stored()).not.toContain(name);
  }
}

beforeEach(async () => {
  localStorage.removeItem("mv-ui");
  lockForTest();
  seed();
  await unlockForTest();
  applyTheme("superstow-light");
  applyExpandedFolders(new Set(OPEN));
  applyBookmarks(BOOKMARKS);
  applyOpenTabs(["n_abc"]);
});

afterEach(() => {
  endSession();
  localStorage.removeItem("mv-ui");
  vi.restoreAllMocks();
});

describe("vault-derived prefs in local storage", () => {
  it("holds no folder name while unlocked", () => {
    expectNoFolderNames();
  });

  it("holds no folder name after a lock, and keeps the theme", () => {
    endSession();
    expectNoFolderNames();
    expect(getThemePreference()).toBe("superstow-light");
  });

  it("holds no folder name after a sign-out, and keeps the theme", async () => {
    await signOutOfServer();
    expectNoFolderNames();
    expect(getThemePreference()).toBe("superstow-light");
  });

  it("gives them back after a lock and unlock, and not while locked", async () => {
    const seen = { kind: "paid-ended", endsAt: "2026-12-01T10:11:12.345Z" } as const;
    markLapseNoticeSeen(seen);
    endSession();
    expect(isLapseNoticeSeen(seen)).toBe(true);
    expect(getExpandedFolders()).toEqual([]);
    expect(getBookmarks()).toEqual([]);

    await unlockForTest();
    expect(getExpandedFolders()).toEqual(OPEN);
    expect(getBookmarks()).toEqual(BOOKMARKS);
  });

  it("keeps each list when the other changes", () => {
    applyExpandedFolders(new Set(["Other"]));
    expect(getBookmarks()).toEqual(BOOKMARKS);
    applyBookmarks([]);
    expect(getExpandedFolders()).toEqual(["Other"]);
  });

  it("writes nothing while locked, and does not wipe what is sealed", async () => {
    endSession();
    const before = stored();
    applyExpandedFolders(new Set(["Secret/Written while locked"]));
    applyBookmarks([{ kind: "folder", folderPath: "Secret/Written while locked" }]);
    expect(stored()).toBe(before);

    await unlockForTest();
    expect(getExpandedFolders()).toEqual(OPEN);
    expect(getBookmarks()).toEqual(BOOKMARKS);
  });

  it("removes a plain-text copy or a by-account-id map on first read, even while locked, and keeps device prefs", () => {
    endSession();
    localStorage.setItem(
      "mv-ui",
      JSON.stringify({
        theme: "superstow-dark",
        expandedFolders: OPEN,
        bookmarks: BOOKMARKS,
        // An earlier build's maps, keyed by the plain account id.
        vaultPrefsByAccount: { [SEED_ACCOUNT_ID]: "sealed" },
        openTabsByAccount: { [SEED_ACCOUNT_ID]: ["n_abc"] },
      }),
    );

    expect(getThemePreference()).toBe("superstow-dark");

    expectNoFolderNames();
    expect(JSON.parse(stored())).toEqual({ theme: "superstow-dark" });
    expect(stored()).not.toContain(SEED_ACCOUNT_ID);
  });

  it("treats a sealed blob this key cannot open as empty, without throwing", async () => {
    const prefs = JSON.parse(stored());
    for (const slot of Object.keys(prefs.vaultPrefsBySlot))
      prefs.vaultPrefsBySlot[slot] = "not an envelope";
    localStorage.setItem("mv-ui", JSON.stringify(prefs));

    expect(getExpandedFolders()).toEqual([]);
    expect(getBookmarks()).toEqual([]);
    applyExpandedFolders(new Set(["Fresh"]));
    expect(getExpandedFolders()).toEqual(["Fresh"]);
  });
});

/** Sign in to another account on this browser, then back to the seeded one. */
async function asAnotherAccount(): Promise<void> {
  endSession();
  store.account_id = "ACRN-OTHER-0002";
  await unlockForTest();
}

async function backToSeedAccount(): Promise<void> {
  endSession();
  store.account_id = SEED_ACCOUNT_ID;
  await unlockForTest();
}

describe("sign-out", () => {
  it("keeps the account's folders, bookmarks and tabs for its next sign-in, and no other account's", async () => {
    applyFontScale(110);
    applyIdleLockMinutes(5);
    const seen = { kind: "paid-ended", endsAt: "2026-12-01T10:11:12.345Z" } as const;
    markLapseNoticeSeen(seen);

    await signOutOfServer();
    // Nor which accounts used this browser: an account id is its sign-in number.
    expect(stored()).not.toContain(SEED_ACCOUNT_ID);
    expect(isLapseNoticeSeen(seen)).toBe(false);
    expect(getThemePreference()).toBe("superstow-light");
    expect(getIdleLockMinutes()).toBe(5);
    expectNoFolderNames();

    await asAnotherAccount();
    expect(getExpandedFolders()).toEqual([]);
    expect(getBookmarks()).toEqual([]);
    expect(getOpenTabs()).toEqual([]);
    // Another account's own lists do not overwrite the first's.
    applyBookmarks([{ kind: "note", noteId: "n_other" }]);
    applyOpenTabs(["n_other"]);

    await backToSeedAccount();
    expect(getExpandedFolders()).toEqual(OPEN);
    expect(getBookmarks()).toEqual(BOOKMARKS);
    expect(getOpenTabs()).toEqual(["n_abc"]);
    await signOutOfServer();
    expect(stored()).not.toContain(SEED_ACCOUNT_ID);
    expect(stored()).not.toContain("ACRN-OTHER-0002");
  });

  it("lock keeps open tabs for the next unlock", async () => {
    endSession();
    await unlockForTest();
    expect(getOpenTabs()).toEqual(["n_abc"]);
  });
});

describe("forgetting this device", () => {
  /** Forget is about the sharing record only: what a sign-out keeps, it keeps. */
  it("keeps the account's folders, bookmarks and tabs, and the theme", async () => {
    const forget = vi.spyOn(transport, "forgetDevice").mockResolvedValue();
    onTestFinished(() => forget.mockRestore());
    renderRouted(ForgetDeviceCard);
    fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
    fireEvent.click(screen.getByRole("button", { name: "Forget and lock" }));
    await waitFor(() => expect(transport.isUnlocked()).toBe(false));

    await unlockForTest();
    expect(getExpandedFolders()).toEqual(OPEN);
    expect(getBookmarks()).toEqual(BOOKMARKS);
    expect(getOpenTabs()).toEqual(["n_abc"]);
    expect(getThemePreference()).toBe("superstow-light");
  });
});

describe("deleting the account", () => {
  it("removes the account's folders, bookmarks and tabs, and keeps the theme", async () => {
    // The server closes this page's connection before it answers. That is
    // the deletion, not a session someone else ended.
    const doubt = vi.fn();
    onTestFinished(onSessionDoubted(doubt));
    const erase = vi
      .spyOn(transport, "deleteAccount")
      .mockImplementation(async () => doubtSession());
    onTestFinished(() => erase.mockRestore());
    renderRouted(DeleteAccountCard);
    fireEvent.input(screen.getByLabelText("Your passphrase"), { target: { value: "pass" } });
    fireEvent.input(screen.getByLabelText(/to confirm/), { target: { value: "delete" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete account" }));
    await waitFor(() => expect(erase).toHaveBeenCalled());
    await waitFor(() => expect(stored()).not.toContain(SEED_ACCOUNT_ID));
    await unlockForTest();
    expect(getBookmarks()).toEqual([]);
    expect(getOpenTabs()).toEqual([]);
    expect(getThemePreference()).toBe("superstow-light");
    expect(doubt).not.toHaveBeenCalled();
  });
});

describe("writing prefs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not throw when storage is full", () => {
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(() => applyTheme("superstow-dark")).not.toThrow();
    expect(() => applyOpenTabs(["n_abc"])).not.toThrow();
    expect(() => applyExpandedFolders(new Set(["Fresh"]))).not.toThrow();
    expect(setItem).toHaveBeenCalled();
  });

  it("does not throw when site data is blocked, where touching localStorage itself throws", () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    try {
      expect(() => applyTheme("superstow-dark")).not.toThrow();
      expect(() => applyOpenTabs(["n_abc"])).not.toThrow();
      expect(getThemePreference()).toBe("system");
      // It runs in a `finally` on the way out of the vault, ahead of the redirect.
      expect(() => forgetSignedInPrefs()).not.toThrow();
    } finally {
      Object.defineProperty(globalThis, "localStorage", real as PropertyDescriptor);
    }
  });
});
