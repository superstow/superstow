import { describe, expect, it } from "vitest";
import { ACCOUNT_NUMBER_REGEX, extractAccountNumber } from "@/lib/auth/account-number";
import { formatRecoveryCard, recoveryCardFilename } from "@/lib/recovery-card";

// Account numbers use the Crockford base32 alphabet (0-9, A-Z minus I/L/O/U),
// matching the backend generator. `DIGITS_SAMPLE` is a synthetic number whose
// groups exercise 0/1/8/9 — the digits the old RFC 4648 `[A-Z2-7]` regex
// wrongly rejected, breaking signup-verify + login against the real backend.
const TEST_ACCOUNT = "ACRN-A3F2-7B7C-4D6E-2F2C";
const DIGITS_SAMPLE = "ACRN-0189-0189-0189-0189";
const TEST_TIMESTAMP = new Date(Date.UTC(2026, 4, 16, 14, 30));

describe("recovery card", () => {
  it("renders the account number into the body", () => {
    const text = formatRecoveryCard(TEST_ACCOUNT, TEST_TIMESTAMP);
    expect(text).toContain(TEST_ACCOUNT);
  });

  it("renders the generated timestamp in UTC", () => {
    const text = formatRecoveryCard(TEST_ACCOUNT, TEST_TIMESTAMP);
    expect(text).toContain("Generated 2026-05-16 14:30 UTC");
  });

  it("warns that recovery is impossible if both factors are lost", () => {
    const text = formatRecoveryCard(TEST_ACCOUNT, TEST_TIMESTAMP);
    expect(text).toContain("Superstow does not retain a way to recover");
    expect(text).toContain("unrecoverable");
  });

  it("derives filename from the last four chars, lowercased", () => {
    expect(recoveryCardFilename(TEST_ACCOUNT)).toBe("superstow-account-2f2c.txt");
  });

  it("extracts the account number from arbitrary surrounding text", () => {
    const text = `prefix text\n${formatRecoveryCard(TEST_ACCOUNT, TEST_TIMESTAMP)}suffix`;
    expect(extractAccountNumber(text)).toBe(TEST_ACCOUNT);
  });

  it("returns null when no valid account number is present", () => {
    expect(extractAccountNumber("not an account number")).toBeNull();
    expect(extractAccountNumber("ACRN-lowercase-1234-5678-9abc")).toBeNull();
  });

  it("matches the strict ACRN format", () => {
    expect(ACCOUNT_NUMBER_REGEX.test(TEST_ACCOUNT)).toBe(true);
    // Crockford uses 0/1/8/9 — these must match (regression for the RFC 4648 bug).
    expect(ACCOUNT_NUMBER_REGEX.test(DIGITS_SAMPLE)).toBe(true);
    expect(ACCOUNT_NUMBER_REGEX.test("ACRN-1234-5678-9ABC-DEFG")).toBe(true);
    // I/L/O/U are excluded from Crockford — must NOT match.
    expect(ACCOUNT_NUMBER_REGEX.test("ACRN-ILOU-ILOU-ILOU-ILOU")).toBe(false);
    expect(ACCOUNT_NUMBER_REGEX.test(TEST_ACCOUNT.toLowerCase())).toBe(false); // lowercase
  });

  it("extracts a Crockford number containing 0/1/8/9 from surrounding text", () => {
    const text = `superstow account recovery card\nAccount number:   ${DIGITS_SAMPLE}\nblah`;
    expect(extractAccountNumber(text)).toBe(DIGITS_SAMPLE);
  });
});
