import { render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetShortcutRegistryForTests,
  activeShortcuts,
  displayCombo,
  type ShortcutDef,
  useShortcutScope,
} from "@/lib/keyboard/registry";

function mountScope(shortcuts: ReadonlyArray<ShortcutDef>) {
  function Harness() {
    useShortcutScope(shortcuts);
    return null;
  }
  return render(() => <Harness />);
}

beforeEach(() => {
  _resetShortcutRegistryForTests();
});

afterEach(() => {
  _resetShortcutRegistryForTests();
});

describe("useShortcutScope", () => {
  it("dispatches a registered handler on the matching keydown", () => {
    const handler = vi.fn();
    mountScope([{ keys: "j", description: "next", handler }]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("matches Shift+D combos via the canonical combo string", () => {
    const handler = vi.fn();
    mountScope([{ keys: "Shift+D", description: "discard", handler }]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "D", shiftKey: true }));
    expect(handler).toHaveBeenCalledOnce();
  });

  it("ignores keys when an input element has focus", () => {
    const handler = vi.fn();
    mountScope([{ keys: "j", description: "next", handler }]);
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(handler).not.toHaveBeenCalled();
    document.body.removeChild(input);
  });

  it("ignores keys when focus is inside an aria-modal=true subtree", () => {
    const handler = vi.fn();
    mountScope([{ keys: "j", description: "next", handler }]);
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    const button = document.createElement("button");
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    expect(handler).not.toHaveBeenCalled();
    document.body.removeChild(dialog);
  });

  it("only the top scope handles — lower scopes are inert", () => {
    const lower = vi.fn();
    const upper = vi.fn();
    mountScope([{ keys: "j", description: "lower", handler: lower }]);
    mountScope([{ keys: "j", description: "upper", handler: upper }]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
    expect(upper).toHaveBeenCalledOnce();
    expect(lower).not.toHaveBeenCalled();
  });

  it("pops the scope on cleanup so the previous one becomes active again", () => {
    const lower = vi.fn();
    const upper = vi.fn();
    mountScope([{ keys: "j", description: "lower", handler: lower }]);
    const upperHarness = mountScope([{ keys: "j", description: "upper", handler: upper }]);
    upperHarness.unmount();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
    expect(lower).toHaveBeenCalledOnce();
    expect(upper).not.toHaveBeenCalled();
  });

  it("activeShortcuts returns the top scope's list", () => {
    mountScope([
      { keys: "j", description: "a", handler: () => {} },
      { keys: "k", description: "b", handler: () => {} },
    ]);
    expect(activeShortcuts()).toHaveLength(2);
    expect(activeShortcuts()[0]?.keys).toBe("j");
  });

  it("matches `/` and `?` punctuation keys", () => {
    const slashHandler = vi.fn();
    const questionHandler = vi.fn();
    mountScope([
      { keys: "/", description: "filter", handler: slashHandler },
      { keys: "?", description: "help", handler: questionHandler },
    ]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "/" }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "?" }));
    expect(slashHandler).toHaveBeenCalledOnce();
    expect(questionHandler).toHaveBeenCalledOnce();
  });
});

describe("displayCombo", () => {
  it("uppercases single letters and adds spacers", () => {
    expect(displayCombo("Shift+d")).toBe("⇧ D");
    expect(displayCombo("?")).toBe("?");
    expect(displayCombo("j")).toBe("J");
  });

  it("translates Escape and Space", () => {
    expect(displayCombo("Escape")).toBe("Esc");
    expect(displayCombo(" ")).toBe("Space");
  });
});
