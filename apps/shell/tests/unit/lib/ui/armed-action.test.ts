import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARMED_TIMEOUT_MS, createArmedAction } from "@/lib/ui/armed-action";

describe("createArmedAction", () => {
  let dispose: () => void = () => {};
  let action: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
  let armed: ReturnType<typeof createArmedAction>;

  beforeEach(() => {
    vi.useFakeTimers();
    action = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);
    createRoot((d) => {
      dispose = d;
      armed = createArmedAction(action, "failed");
    });
  });

  afterEach(() => {
    dispose();
    vi.useRealTimers();
  });

  it("arms on the first click and runs on the second", () => {
    armed.click("a");
    expect(armed.armedId()).toBe("a");
    expect(action).not.toHaveBeenCalled();
    armed.click("a");
    expect(action).toHaveBeenCalledWith("a");
    expect(armed.armedId()).toBeNull();
  });

  it("disarms after the timeout", () => {
    armed.click("a");
    vi.advanceTimersByTime(ARMED_TIMEOUT_MS);
    expect(armed.armedId()).toBeNull();
    armed.click("a");
    expect(action).not.toHaveBeenCalled();
  });

  it("disarm clears the armed row, so the next click only arms it again", () => {
    armed.click("a");
    armed.disarm("a");
    expect(armed.armedId()).toBeNull();
    armed.click("a");
    expect(action).not.toHaveBeenCalled();
    expect(armed.armedId()).toBe("a");
  });

  it("disarm with an id leaves another armed row alone", () => {
    armed.click("a");
    armed.disarm("b");
    expect(armed.armedId()).toBe("a");
    armed.disarm("a");
    expect(armed.armedId()).toBeNull();
  });

  it("disarm does nothing while nothing is armed", () => {
    armed.disarm("a");
    expect(armed.armedId()).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });
});
