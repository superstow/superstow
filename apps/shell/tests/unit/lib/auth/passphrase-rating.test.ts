import { createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createPassphraseRating } from "@/lib/auth/passphrase-rating";
import { STRENGTH_CHECK_FAILED, type StrengthLevel } from "@/lib/auth/passphrase-strength";

const rate = vi.hoisted(() => vi.fn<(value: string) => Promise<StrengthLevel>>());
vi.mock("@/lib/auth/passphrase-strength", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/passphrase-strength")>()),
  ratePassphrase: rate,
}));

/** A surface as the two passphrase forms have it: the value typed, the
 *  verdicts handed over, and one error line. */
function surface() {
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const rated: Array<[string, StrengthLevel]> = [];
  const rateValue = createPassphraseRating({
    current: value,
    onRated: (v, level) => rated.push([v, level]),
    error,
    setError,
  });
  const type = (v: string) => {
    setValue(v);
    return rateValue(v);
  };
  return { type, rated, error, setError };
}

describe("createPassphraseRating", () => {
  it("hands over the verdict for the value still typed", async () => {
    rate.mockResolvedValueOnce("good");
    const s = surface();
    await s.type("orbit kettle wallpaper");
    expect(rate).toHaveBeenLastCalledWith("orbit kettle wallpaper");
    expect(s.rated).toEqual([["orbit kettle wallpaper", "good"]]);
  });

  it("drops a slower verdict for a value since replaced", async () => {
    let first: (level: StrengthLevel) => void = () => {};
    rate
      .mockImplementationOnce(() => new Promise((resolve) => (first = resolve)))
      .mockResolvedValueOnce("strong");
    const s = surface();
    const older = s.type("orbit");
    await s.type("orbit kettle wallpaper");
    first("weak");
    await older;
    expect(s.rated).toEqual([["orbit kettle wallpaper", "strong"]]);
  });

  it("says why when the check cannot load, and clears that once it can", async () => {
    rate.mockRejectedValueOnce(new Error("chunk failed")).mockResolvedValueOnce("fair");
    const s = surface();
    await s.type("orbit");
    expect(s.error()).toBe(STRENGTH_CHECK_FAILED);
    expect(s.rated).toEqual([]);
    await s.type("orbit kettle");
    expect(s.error()).toBeNull();
  });

  it("leaves any other error in place", async () => {
    rate.mockResolvedValueOnce("fair");
    const s = surface();
    s.setError("Too many attempts.");
    await s.type("orbit kettle");
    expect(s.error()).toBe("Too many attempts.");
  });
});
