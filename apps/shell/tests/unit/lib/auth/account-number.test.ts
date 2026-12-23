import { describe, expect, it } from "vitest";
import { extractAccountNumber, normalizeAccountNumber } from "@/lib/auth/account-number";
import { formatRecoveryCard } from "@/lib/recovery-card";

const CANONICAL = "ACRN-A3F2-7B7C-4D6E-2F2C";

/** A real number can have the prefix's own letters as its first group. */
const ACRN_FIRST = "ACRN-ACRN-7B7C-4D6E-2F2C";

describe("a number after a prefix that is already in the field", () => {
  it.each([
    ["typed after it", CANONICAL, CANONICAL],
    ["pasted after it", `ACRN-${CANONICAL}`, CANONICAL],
    ["pasted before it", `${CANONICAL}ACRN-`, CANONICAL],
    ["the whole card after it", `ACRN-${formatRecoveryCard(CANONICAL)}`, CANONICAL],
    ["first group ACRN, alone", ACRN_FIRST, ACRN_FIRST],
    ["first group ACRN, pasted after it", `ACRN-${ACRN_FIRST}`, ACRN_FIRST],
  ])("is found whole: %s", (_how, input, number) => {
    expect(extractAccountNumber(input)).toBe(number);
    expect(normalizeAccountNumber(input)).toBe(number);
  });

  it.each([
    ["the rest of it", CANONICAL.slice(5), CANONICAL],
    ["all of it", CANONICAL, CANONICAL],
    ["all of it, first group ACRN", ACRN_FIRST, ACRN_FIRST],
  ])("is found whole when typed a key at a time: %s", (_how, keys, number) => {
    // The sign-up field swaps its text for the number as soon as one is found.
    const field = [...keys].reduce((text, key) => {
      const typed = text + key;
      return extractAccountNumber(typed) ?? typed;
    }, "ACRN-");
    expect(field).toBe(number);
  });
});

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
    const card = `superstow account recovery card\nAccount number: ${CANONICAL}\nblah blah`;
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

  it("normalizes a number containing 0/1/8/9 (Crockford digits)", () => {
    // Regression: these digits aren't in RFC 4648 [A-Z2-7] but ARE in Crockford
    // — the old alphabet rejected most real account numbers at login.
    expect(normalizeAccountNumber("ACRN-0189-0189-0189-0189")).toBe("ACRN-0189-0189-0189-0189");
    expect(normalizeAccountNumber("1111-8888-9999-0000")).toBe("ACRN-1111-8888-9999-0000");
  });

  it("rejects inputs whose only characters are excluded from Crockford (I/L/O/U)", () => {
    // None of I, L, O, U are valid Crockford chars, so nothing is extracted.
    expect(normalizeAccountNumber("ILOU-ILOU-ILOU-ILOU")).toBeNull();
  });

  it("rejects the empty string", () => {
    expect(normalizeAccountNumber("")).toBeNull();
  });
});
