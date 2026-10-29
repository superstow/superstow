/**
 * Kept unsaved edits are plaintext held for the account that typed them. A
 * lock or sign-out, or another account signing in on the same tab, must drop
 * them, and a save that fails after that must not bring them back.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claimUnsavedEdits,
  forgetUnsavedEdits,
  unsavedEdit,
  unsavedEditKeeper,
} from "@/lib/notes/unsaved-edits";
import { beginSession, endSession, sessionStore, signOutOfServer } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const EDIT = { markdown: "account A's words", baseSnapshotId: "snap-1" };

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  await unlockForTest();
  beginSession("bearer-a", "account-a");
});

afterEach(() => {
  forgetUnsavedEdits();
  sessionStore.signOut();
  lockForTest();
});

describe("unsaved edits", () => {
  it("are dropped when a different account signs in", () => {
    unsavedEditKeeper()("note-1", EDIT);
    beginSession("bearer-b", "account-b");
    expect(unsavedEdit("note-1")).toBeUndefined();
  });

  it("are dropped on lock or sign-out, which the same account cannot undo", () => {
    unsavedEditKeeper()("note-1", EDIT);
    endSession();
    beginSession("bearer-a2", "account-a");
    expect(unsavedEdit("note-1")).toBeUndefined();
  });

  it("are dropped by signing out of the server", async () => {
    unsavedEditKeeper()("note-1", EDIT);
    await signOutOfServer();
    expect(unsavedEdit("note-1")).toBeUndefined();
  });

  /// The save sent by a closed editor can fail long after the editor closed.
  /// If the account signed out meanwhile, that failure keeps nothing.
  it("are not kept by a save that fails after lock, sign-out or an account switch", () => {
    const beforeSignOut = unsavedEditKeeper();
    endSession();
    beforeSignOut("note-1", EDIT);
    expect(unsavedEdit("note-1")).toBeUndefined();

    beginSession("bearer-a", "account-a");
    const beforeSwitch = unsavedEditKeeper();
    claimUnsavedEdits("account-b");
    beforeSwitch("note-2", EDIT);
    expect(unsavedEdit("note-2")).toBeUndefined();
  });
});
