import { render } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetShortcutRegistryForTests,
  activeShortcuts,
  displayCombo,
  matchesCombo,
  type ShortcutDef,
  useShortcutScope,
} from "@/lib/keyboard/registry";

function mountScope(
  shortcuts: ReadonlyArray<ShortcutDef>,
  options?: { readonly passThrough?: boolean },
) {
  function Harness() {
    useShortcutScope(shortcuts, options);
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

  it("acts once for a key held down, unless the shortcut repeats", () => {
    const accept = vi.fn();
    const next = vi.fn();
    mountScope([
      { keys: "a", description: "accept", handler: accept },
      { keys: "j", description: "next", repeats: true, handler: next },
    ]);
    for (const key of ["a", "j"]) {
      for (const repeat of [false, true, true]) {
        const event = new KeyboardEvent("keydown", { key, repeat, cancelable: true });
        document.dispatchEvent(event);
        // Still ours, or a held Mod+n would open a browser window.
        expect(event.defaultPrevented).toBe(true);
      }
    }
    expect(accept).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(3);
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

  // The rest of a word must not act on the page the field stood in.
  it.each([
    ["typing goes on", ["h", "e"], 0, 0],
    ["the person paused", ["h", "e"], 10_000, 1],
    ["Enter closed it", ["h", "Enter"], 0, 1],
    ["the person pressed on the page", ["h", "pointer"], 0, 1],
  ])("once the field typed in has lost the focus, and %s", (_when, before, pause, acts) => {
    vi.useFakeTimers();
    const handler = vi.fn();
    mountScope([{ keys: "a", description: "accept", handler }]);
    const input = document.body.appendChild(document.createElement("input"));
    for (const key of before) {
      if (key !== "pointer") {
        input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      }
    }
    // Drawn again, it may still be on the page.
    input.blur();
    if (before.includes("pointer")) {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    }
    vi.advanceTimersByTime(pause);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(handler).toHaveBeenCalledTimes(acts);
    input.remove();
    vi.useRealTimers();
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

  it("ignores keys while a dialog is open even when focus has fallen to body", () => {
    const handler = vi.fn();
    mountScope([{ keys: "a", description: "accept", handler }]);
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    dialog.textContent = "Plain text the person clicked";
    document.body.appendChild(dialog);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(handler).not.toHaveBeenCalled();
    document.body.removeChild(dialog);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(handler).toHaveBeenCalledOnce();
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

  it("a scope that passes through answers first, and leaves other keys to the one below", () => {
    const bottom = vi.fn();
    const lower = vi.fn();
    const upper = vi.fn();
    mountScope([{ keys: "x", description: "bottom", handler: bottom }]);
    mountScope([
      { keys: "j", description: "lower j", handler: lower },
      { keys: "k", description: "lower k", handler: lower },
    ]);
    mountScope([{ keys: "j", description: "upper j", handler: upper }], { passThrough: true });
    for (const key of ["j", "k", "x"]) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key }));
    }
    expect(upper).toHaveBeenCalledOnce();
    expect(lower).toHaveBeenCalledOnce();
    expect(bottom).not.toHaveBeenCalled();
    expect(activeShortcuts().map((s) => s.description)).toEqual(["upper j", "lower j", "lower k"]);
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
    // As a physical keyboard sends it: `?` is typed with Shift held.
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "?", shiftKey: true, code: "Slash" }),
    );
    expect(slashHandler).toHaveBeenCalledOnce();
    expect(questionHandler).toHaveBeenCalledOnce();
  });

  it("counts Shift for letters, so `Shift+D` is not `d`", () => {
    const shiftD = vi.fn();
    const d = vi.fn();
    mountScope([
      { keys: "Shift+D", description: "bulk discard", handler: shiftD },
      { keys: "d", description: "discard", handler: d },
    ]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "D", shiftKey: true }));
    expect(shiftD).toHaveBeenCalledOnce();
    expect(d).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "d" }));
    expect(shiftD).toHaveBeenCalledOnce();
    expect(d).toHaveBeenCalledOnce();
  });

  it("counts Shift for named keys and for Space", () => {
    const tab = vi.fn();
    const space = vi.fn();
    mountScope([
      { keys: "Tab", description: "plain tab", handler: tab },
      { keys: " ", description: "plain space", handler: space },
    ]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: " ", shiftKey: true }));
    expect(tab).not.toHaveBeenCalled();
    expect(space).not.toHaveBeenCalled();
  });
});

describe("matchesCombo", () => {
  const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

  it("reads Mod as Ctrl or Cmd, and has no Ctrl+ of its own to match", () => {
    expect(matchesCombo("Mod+k", key({ key: "k", ctrlKey: true }))).toBe(true);
    expect(matchesCombo("Mod+K", key({ key: "k", metaKey: true }))).toBe(true);
    expect(matchesCombo("Mod+k", key({ key: "K", ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(matchesCombo("Mod+k", key({ key: "k", ctrlKey: true, altKey: true }))).toBe(false);
    expect(matchesCombo("Ctrl+k", key({ key: "k", ctrlKey: true }))).toBe(false);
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
