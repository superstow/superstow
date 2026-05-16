import { describe, expect, it } from "vitest";
import { normalizeAccountNumber } from "@/lib/auth/normalize-account-number";

const CANONICAL = "ACRN-A3F2-7B7C-4D6E-2F2C";

describe("normalizeAccountNumber", () => {
  it("returns the canonical form unchanged", () => {
    expect(normalizeAccountNumber(CANONICAL)).toBe(CANONICAL);
  });

  it("accepts lowercase input", () => {
    expect(normalizeAccountNumber("acrn-a3f2-7b7c-4d6e-2f2c")).toBe(CANONICAL);
  });

  it("accepts input without dashes", () => {
    expect(normalizeAccountNumber("ACRNA3F27B7C4D6E2F2C")).toBe(CANONICAL);
  });

  it("accepts input with spaces", () => {
    expect(normalizeAccountNumber("ACRN A3F2 7B7C 4D6E 2F2C")).toBe(CANONICAL);
  });

  it("accepts input without the ACRN prefix", () => {
    expect(normalizeAccountNumber("A3F2-7B7C-4D6E-2F2C")).toBe(CANONICAL);
  });

  it("extracts the number from arbitrary surrounding text", () => {
    const card = `mondview account recovery card\nAccount number: ${CANONICAL}\nblah blah`;
    expect(normalizeAccountNumber(card)).toBe(CANONICAL);
  });

  it("rejects inputs with too few base32 chars", () => {
    expect(normalizeAccountNumber("ACRN-A3F2-7B7C-4D6E")).toBeNull();
  });

  it("when a canonical match exists alongside extra trailing chars, takes the match (recovery-card paste behaviour)", () => {
    expect(normalizeAccountNumber(`${CANONICAL} and trailing words`)).toBe(CANONICAL);
  });

  it("rejects loose input that contains too many base32 chars without a canonical match", () => {
    // Plenty of base32 chars but not in the canonical pattern; ambiguous, reject.
    expect(normalizeAccountNumber("A3F27B7C4D6E2F2CEXTRA")).toBeNull();
  });

  it("rejects inputs containing non-base32 characters when no canonical match is present", () => {
    // 1, 8, 9 aren't in [A-Z2-7]; without enough valid chars left, reject.
    expect(normalizeAccountNumber("1111-8888-9999-0000")).toBeNull();
  });

  it("rejects the empty string", () => {
    expect(normalizeAccountNumber("")).toBeNull();
  });
});
