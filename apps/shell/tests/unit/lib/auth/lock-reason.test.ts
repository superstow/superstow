/**
 * What the lock screen says happened. A `?reason=` this app did not write is
 * ignored rather than shown, and each reason gets a sentence that is true of it.
 */

import { describe, expect, it } from "vitest";
import { lockReasonOf, lockReasonSentence } from "@/lib/auth/lock-reason";

describe("the lock screen's reason", () => {
  it.each([
    { raw: "locked", says: /you locked/i },
    { raw: "idle", says: /no activity/i },
    { raw: "forgot", says: /forgotten/i },
    { raw: "reload", says: /lock time had passed/i },
    { raw: "passphrase", says: /passphrase was changed/i },
    { raw: "elsewhere", says: /another tab, or after your lock time/i },
    { raw: "account", says: /another account signed in/i },
    { raw: undefined, says: /^Enter your passphrase/ },
    { raw: "<script>", says: /^Enter your passphrase/ },
    { raw: ["idle"], says: /^Enter your passphrase/ },
  ])("$raw", ({ raw, says }) => {
    expect(lockReasonSentence(lockReasonOf(raw))).toMatch(says);
  });
});
