/**
 * The key kept on this device for a reload, at the web transport against the
 * fake server. A second transport on the same kept-key store is the next page
 * load. Which decision a page takes is `resumeDecision`'s table
 * (idle-lock.test.ts); this pins what wipes the kept key, and that what a
 * reload opens is the account's own key.
 */

import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { _loadFromHistoryForTests } from "@/lib/auth/tab-lock";
import {
  createMemoryKeptKeyStore,
  type KeptKeyStore,
  sealKept,
  watchKeptExpiry,
} from "@/lib/transport/kept-key";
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

const page = () =>
  makeHttpTransport({ keptKeys: kept, lockTimeMs: () => PERIOD, now: () => clock });
let watching = false;
/** Let what a page queued on the store run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  installFakeServer(KDF);
  // Where a page locked is kept for the tab: each test is a tab of its own.
  sessionStorage.clear();
  clock = 1_000_000;
  kept = createMemoryKeptKeyStore();
});

describe("the key kept for a reload", () => {
  it.each<{
    readonly name: string;
    readonly before: (t: Transport) => Promise<void> | void;
    readonly resumes: boolean;
    /** Where the lock screen of a page loaded again in this tab returns to. */
    readonly returns?: string;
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
    {
      name: "a reload with no activity, then the rest of the lock time",
      before: async () => {
        clock += PERIOD - MINUTE;
        await page().resume({ accountId: ACCOUNT, timeoutMs: PERIOD });
        clock += MINUTE;
      },
      resumes: false,
    },
    {
      name: "this tab's idle lock, while another tab was in use",
      before: async (t) => {
        clock += PERIOD - MINUTE;
        const other = page();
        await other.resume({ accountId: ACCOUNT, timeoutMs: PERIOD });
        other.markActive();
        clock += 2 * MINUTE;
        t.lock({ ifIdleFor: PERIOD });
      },
      resumes: true,
    },
    {
      name: "the person locked",
      before: (t) => t.lock({ reason: "locked", page: "/notes/n1" }),
      resumes: false,
      returns: "/notes/n1",
    },
    { name: "the person forgot this device", before: (t) => t.forgetDevice(), resumes: false },
    {
      name: "the passphrase changed",
      before: async (t) => {
        await t.changePassphrase({ current: TEST_SECRET.passphrase, next: "another passphrase" });
      },
      resumes: false,
    },
  ])("after $name, a reload resumes: $resumes", async ({ before, resumes, returns }) => {
    const first = page();
    await first.unlock(TEST_SECRET);
    const sealed = first.localPrefs.seal("Legal/Divorce");
    await before(first);

    const reload = page();
    const decision = await reload.resume({ accountId: ACCOUNT, timeoutMs: PERIOD });

    expect(decision === "resume").toBe(resumes);
    expect(reload.isUnlocked()).toBe(resumes);
    // A page that locked itself is still locked there, and for the same reason.
    // Back from it, that is, as a page load from history.
    _loadFromHistoryForTests(true);
    onTestFinished(() => _loadFromHistoryForTests(null));
    const shown = reload.lockShown("/settings");
    expect(shown?.page ?? null).toBe(returns ?? null);
    expect((shown?.reason ?? null) !== null).toBe(returns !== undefined);
    // What it opened is the account's own key.
    if (resumes) expect(reload.localPrefs.open(sealed as string)).toBe("Legal/Divorce");
    // Whatever was not opened is gone, so a later reload cannot open it either.
    if (!resumes) expect(await kept.read()).toBeUndefined();
  });

  // No resume: a page that never unlocks (the lock screen, a public page, a
  // page opened offline) still wipes a key whose lock time has passed.
  it.each<{
    readonly name: string;
    readonly sweep: () => Promise<void>;
  }>([
    {
      name: "a page opening",
      sweep: async () => {
        page();
        await settle();
      },
    },
    {
      name: "a page already open, such as the lock screen",
      sweep: async () => {
        // Opened once, on the first look; it looks again by itself.
        if (!watching) {
          watching = true;
          const stop = watchKeptExpiry({
            store: kept,
            periodMs: () => PERIOD,
            now: () => clock,
            everyMs: 1,
          });
          onTestFinished(stop);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    },
  ])("is wiped without a resume by $name, once the lock time passes", async ({ sweep }) => {
    watching = false;
    await page().unlock(TEST_SECRET);
    clock += PERIOD - MINUTE;
    await sweep();
    expect(await kept.read()).toBeDefined();
    clock += MINUTE;
    await sweep();
    expect(await kept.read()).toBeUndefined();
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

  /** Locked and open mean the same in every tab: a page that locked opens from
   *  the key another tab kept since by unlocking, once it hears of that unlock,
   *  and only then. An idle lock leaves the key kept while another tab is in
   *  use, for a reload; it does not reopen the page that locked. */
  it.each<{
    readonly name: string;
    readonly lock: (t: Transport) => Promise<void> | void;
    readonly otherUnlocks: boolean;
    readonly resumes: boolean;
  }>([
    {
      name: "Lock vault, before another tab unlocks",
      lock: (t) => t.lock(),
      otherUnlocks: false,
      resumes: false,
    },
    {
      name: "Lock vault, once another tab has unlocked",
      lock: (t) => t.lock(),
      otherUnlocks: true,
      resumes: true,
    },
    {
      name: "an idle lock while another tab is in use",
      lock: async (t) => {
        const other = page();
        await other.resume({ accountId: ACCOUNT, timeoutMs: PERIOD });
        clock += PERIOD;
        other.markActive();
        t.lock({ ifIdleFor: PERIOD });
      },
      otherUnlocks: false,
      resumes: false,
    },
  ])("a page that locked by $name opens without the passphrase: $resumes", async ({
    lock,
    otherUnlocks,
    resumes,
  }) => {
    const t = page();
    await t.unlock(TEST_SECRET);
    await lock(t);
    if (otherUnlocks) await page().unlock(TEST_SECRET);
    expect(
      await t.resume({ accountId: ACCOUNT, timeoutMs: PERIOD, unlockedElsewhere: otherUnlocks }),
    ).toBe(resumes ? "resume" : "none");
    expect(t.isUnlocked()).toBe(resumes);
  });

  it("is not opened by a resume a lock overtook", async () => {
    await page().unlock(TEST_SECRET);
    const reload = page();
    const resuming = reload.resume({ accountId: ACCOUNT, timeoutMs: PERIOD });
    reload.lock();
    expect(await resuming).toBe("none");
    expect(reload.isUnlocked()).toBe(false);
  });

  /** What an open page learns from the kept key: the last activity in any tab,
   *  and whether another tab has locked the vault since. */
  it.each<{
    readonly name: string;
    readonly after: (t: Transport, other: Transport) => Promise<void> | void;
    readonly says: "active" | "gone" | "other-account" | null;
  }>([
    { name: "nothing happened", after: () => undefined, says: "active" },
    { name: "another tab locked", after: (_t, other) => other.lock(), says: "gone" },
    {
      name: "another tab wiped it for a sign-out",
      after: (_t, other) => other.forgetKept(),
      says: "gone",
    },
    {
      name: "the lock time passed with no tab in use",
      after: () => {
        clock += PERIOD;
        page();
      },
      says: "gone",
    },
    {
      name: "another tab signed in to another account",
      after: async () => {
        await kept.write(await sealKept(new Uint8Array(32), "ACRN-OTHER-0002", clock));
      },
      says: "other-account",
    },
    {
      name: "this page wiped it itself, for a new passphrase",
      after: (t) => t.forgetKept(),
      says: null,
    },
  ])("after $name, an open page reads $says", async ({ after, says }) => {
    const t = page();
    await t.unlock(TEST_SECRET);
    const other = page();
    await other.resume({ accountId: ACCOUNT, timeoutMs: PERIOD });
    clock += MINUTE;
    other.markActive();
    await after(t, other);
    await settle();
    const read = await t.keptActivity();
    expect(typeof read === "object" && read !== null ? "active" : read).toBe(says);
    if (says === "active") expect(read).toEqual({ lastActive: clock });
  });

  it("does not hold up an unlock on storage that does not answer", async () => {
    const stuck: KeptKeyStore = {
      ...createMemoryKeptKeyStore(),
      write: () => new Promise(() => undefined),
    };
    const t = makeHttpTransport({ keptKeys: stuck, now: () => clock });
    await t.unlock(TEST_SECRET);
    expect(t.isUnlocked()).toBe(true);
  }, 4000);
});
