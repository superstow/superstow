import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCopy } from "@/lib/ui/copy";

describe("createCopy", () => {
  let dispose: () => void = () => {};
  let writeText: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  let copier: ReturnType<typeof createCopy>;

  beforeEach(() => {
    vi.useFakeTimers();
    writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    createRoot((d) => {
      dispose = d;
      copier = createCopy();
    });
  });

  afterEach(() => {
    dispose();
    vi.useRealTimers();
  });

  it("copies the text, flags its key, and says it copied", async () => {
    await expect(copier.copy("abc", "account")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("abc");
    expect(copier.copied()).toBe("account");
  });

  it("clears the flag after the reset time", async () => {
    await copier.copy("abc");
    vi.advanceTimersByTime(1499);
    expect(copier.copied()).toBe("abc");
    vi.advanceTimersByTime(1);
    expect(copier.copied()).toBeNull();
  });

  it("says it did not copy when the clipboard refuses, and flags nothing", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    await expect(copier.copy("abc")).resolves.toBe(false);
    expect(copier.copied()).toBeNull();
  });
});
