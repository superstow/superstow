import { describe, expect, it } from "vitest";
import {
  ACCOUNT_NUMBER_REGEX,
  extractAccountNumber,
  formatRecoveryCard,
  recoveryCardFilename,
} from "@/lib/recovery-card";

// Valid base32 alphabet [A-Z2-7]; the mockup's example in the spec contains
// 9 and 1 which aren't in the alphabet — it's illustrative, not canonical.
const TEST_ACCOUNT = "ACRN-A3F2-7B7C-4D6E-2F2C";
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
    expect(text).toContain("mondview does not retain a way to recover");
    expect(text).toContain("unrecoverable");
  });

  it("derives filename from the last four chars, lowercased", () => {
    expect(recoveryCardFilename(TEST_ACCOUNT)).toBe("mondview-account-2f2c.txt");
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
    expect(ACCOUNT_NUMBER_REGEX.test("ACRN-1234-5678-9ABC-DEFG")).toBe(false); // 0,1,8,9 not in base32
    expect(ACCOUNT_NUMBER_REGEX.test(TEST_ACCOUNT.toLowerCase())).toBe(false); // lowercase
  });
});
