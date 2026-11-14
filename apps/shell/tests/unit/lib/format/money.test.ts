import { describe, expect, it } from "vitest";
import { formatMinorAmount } from "@/lib/format/money";

describe("formatMinorAmount", () => {
  it("shows cents for currencies that have them", () => {
    expect(formatMinorAmount(500, "usd")).toBe("5.00 USD");
    expect(formatMinorAmount(1085, "eur")).toBe("10.85 EUR");
    expect(formatMinorAmount(17106, "twd")).toBe("171.06 TWD");
  });

  it("does not divide currencies without a minor unit", () => {
    expect(formatMinorAmount(831, "jpy")).toBe("831 JPY");
    expect(formatMinorAmount(6900, "KRW")).toBe("6900 KRW");
  });

  it("falls back to two decimals for a code it cannot read", () => {
    expect(formatMinorAmount(500, "us")).toBe("5.00 US");
  });
});
