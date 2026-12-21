/**
 * The key kept on this device for a reload, at the web transport against the
 * fake server. A second transport on the same kept-key store is the next page
 * load. Which decision a page takes is `resumeDecision`'s table
 * (idle-lock.test.ts); this pins what wipes the kept key, and that what a
 * reload opens is the account's own key.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryKeptKeyStore, type KeptKeyStore } from "@/lib/transport/kept-key";
import type { Transport } from "@/lib/transport/types";
import { installFakeServer } from "./fake-server";
import {
  TEST_ACCOUNT as ACCOUNT,
  TEST_KDF as KDF,
  makeHttpTransport,
  TEST_SECRET,
} from "./harness";

const MINUTE = 60_000;
const PERIOD = 15 * MINUTE;

let clock = 0;
let kept: KeptKeyStore;

const page = () => makeHttpTransport({ keptKeys: kept, now: () => clock });

beforeEach(() => {
  installFakeServer(KDF);
  clock = 1_000_000;
  kept = createMemoryKeptKeyStore();
});

describe("the key kept for a reload", () => {
  it.each<{
    readonly name: string;
    readonly before: (t: Transport) => Promise<void> | void;
    readonly resumes: boolean;
  }>([
    { name: "nothing happened", before: () => undefined, resumes: true },
    {
      name: "activity kept it going past the first period",
      before: (t) => {
        clock += PERIOD - MINUTE;
        t.markActive();
        clock += PERIOD - MINUTE;
      },
      resumes: true,
    },
    {
      name: "the lock time passed",
      before: () => {
        clock += PERIOD;
      },
      resumes: false,
    },
    { name: "the person locked", before: (t) => t.lock(), resumes: false },
    { name: "the person forgot this device", before: (t) => t.forgetDevice(), resumes: false },
    {
      name: "the passphrase changed",
      before: async (t) => {
        await t.changePassphrase({ current: TEST_SECRET.passphrase, next: "another passphrase" });
      },
      resumes: false,
    },
  ])("after $name, a reload resumes: $resumes", async ({ before, resumes }) => {
    const first = page();
    await first.unlock(TEST_SECRET);
    const sealed = first.localPrefs.seal("Legal/Divorce");
    await before(first);

    const reload = page();
    const decision = await reload.resume({ accountId: ACCOUNT, timeoutMs: PERIOD });

    expect(decision === "resume").toBe(resumes);
    expect(reload.isUnlocked()).toBe(resumes);
    // What it opened is the account's own key.
    if (resumes) expect(reload.localPrefs.open(sealed as string)).toBe("Legal/Divorce");
    // Whatever was not opened is gone, so a later reload cannot open it either.
    if (!resumes) expect(await kept.read()).toBeUndefined();
  });

  it("is never opened for another account, and is wiped when asked", async () => {
    await page().unlock(TEST_SECRET);
    const reload = page();
    expect(await reload.resume({ accountId: "ACRN-OTHER-0002", timeoutMs: PERIOD })).toBe(
      "other-account",
    );
    expect(reload.isUnlocked()).toBe(false);
    expect(await kept.read()).toBeUndefined();
  });

  it("is not opened again in a page that has locked", async () => {
    const t = page();
    await t.unlock(TEST_SECRET);
    t.lock();
    // Even with a key kept by another tab since.
    await page().unlock(TEST_SECRET);
    expect(await t.resume({ accountId: ACCOUNT, timeoutMs: PERIOD })).toBe("none");
    expect(t.isUnlocked()).toBe(false);
  });
});
