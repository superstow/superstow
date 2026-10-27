/**
 * The flag the public pages read follows the transport's lock state.
 */

import { createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import { mirrorOpenState, vaultIsOpen } from "@/lib/transport/open-flag";

describe("open flag", () => {
  it("follows the transport as it unlocks and locks", () => {
    const [unlocked, setUnlocked] = createSignal(false);
    const dispose = mirrorOpenState({ isUnlocked: unlocked });
    expect(vaultIsOpen()).toBe(false);
    setUnlocked(true);
    expect(vaultIsOpen()).toBe(true);
    setUnlocked(false);
    expect(vaultIsOpen()).toBe(false);
    dispose();
  });
});
