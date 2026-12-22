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

  // Long enough for a deliberate second click: about 4 seconds was too short.
  it("stays armed for a deliberate second click, then disarms after the timeout", () => {
    armed.click("a");
    vi.advanceTimersByTime(9_000);
    expect(armed.armedId()).toBe("a");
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

  it("refuses to arm or run anything while an action is pending", async () => {
    let finish: () => void = () => {};
    action.mockImplementationOnce(() => new Promise<void>((done) => (finish = done)));
    armed.click("a");
    armed.click("a");
    expect(armed.pendingId()).toBe("a");

    // A second row cannot arm, and its second click cannot run, while "a" runs.
    armed.click("b");
    expect(armed.armedId()).toBeNull();
    armed.click("b");
    expect(action).toHaveBeenCalledTimes(1);

    finish();
    await vi.waitFor(() => expect(armed.pendingId()).toBeNull());
    armed.click("b");
    expect(armed.armedId()).toBe("b");
  });

  describe("Escape anywhere on the page", () => {
    const pressEscape = () => {
      const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      document.body.dispatchEvent(e);
      return e;
    };

    it("disarms, and stops there so a drawer does not also close", () => {
      const onPageEscape = vi.fn();
      document.addEventListener("keydown", onPageEscape);
      try {
        armed.click("a");
        pressEscape();
        expect(armed.armedId()).toBeNull();
        expect(onPageEscape).not.toHaveBeenCalled();
        armed.click("a");
        expect(action).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener("keydown", onPageEscape);
      }
    });

    it("is left alone while nothing is armed", () => {
      const onPageEscape = vi.fn();
      document.addEventListener("keydown", onPageEscape);
      try {
        pressEscape();
        expect(onPageEscape).toHaveBeenCalledTimes(1);
        armed.click("a");
        armed.disarm("a");
        pressEscape();
        expect(onPageEscape).toHaveBeenCalledTimes(2);
      } finally {
        document.removeEventListener("keydown", onPageEscape);
      }
    });

    it("is left to a dialog open above the button", () => {
      const dialog = document.createElement("div");
      dialog.setAttribute("aria-modal", "true");
      document.body.append(dialog);
      try {
        armed.click("a");
        pressEscape();
        expect(armed.armedId()).toBe("a");
      } finally {
        dialog.remove();
      }
    });
  });
});

describe("createArmedAction holding what goes", () => {
  it("takes the value when it arms, and runs with that value", () => {
    let source = ["one"];
    const action = vi.fn<(id: string, held: ReadonlyArray<string>) => Promise<void>>();
    action.mockResolvedValue(undefined);
    createRoot((dispose) => {
      const armed = createArmedAction(action, "failed", () => [...source]);
      armed.click("a");
      expect(armed.held()).toEqual(["one"]);
      // Something lands in the list while armed: it does not go with this run.
      source = ["one", "two"];
      expect(armed.held()).toEqual(["one"]);
      armed.click("a");
      expect(action).toHaveBeenCalledWith("a", ["one"]);
      expect(armed.held()).toBeUndefined();
      dispose();
    });
  });
});
