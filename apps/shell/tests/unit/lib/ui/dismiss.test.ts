import { createRoot } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissOnEscape, dismissOnPressOutside } from "@/lib/ui/dismiss";

function press(target: EventTarget): void {
  target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
}

function key(name: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  return event;
}

describe("dismissOnPressOutside", () => {
  let panel: HTMLElement;
  let trigger: HTMLElement;
  let outside: HTMLElement;

  beforeEach(() => {
    panel = document.createElement("div");
    panel.append(document.createElement("span"));
    trigger = document.createElement("button");
    outside = document.createElement("p");
    document.body.append(panel, trigger, outside);
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it("dismisses on a press outside every element it is told about", () => {
    const dismiss = vi.fn();
    const dispose = createRoot((d) => {
      dismissOnPressOutside(() => [panel, trigger], dismiss);
      return d;
    });
    press(panel.firstElementChild as Element);
    press(trigger);
    expect(dismiss).not.toHaveBeenCalled();
    press(outside);
    expect(dismiss).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("hears the press before the page does, so nothing under it can swallow it", () => {
    const dismiss = vi.fn();
    outside.addEventListener("pointerdown", (e) => e.stopPropagation());
    const dispose = createRoot((d) => {
      dismissOnPressOutside(() => [panel], dismiss);
      return d;
    });
    press(outside);
    expect(dismiss).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("treats an element not there yet as outside nothing", () => {
    const dismiss = vi.fn();
    const dispose = createRoot((d) => {
      dismissOnPressOutside(() => [undefined, panel], dismiss);
      return d;
    });
    press(panel);
    expect(dismiss).not.toHaveBeenCalled();
    press(outside);
    expect(dismiss).toHaveBeenCalledTimes(1);
    dispose();
  });

  it("stops listening when its owner goes", () => {
    const dismiss = vi.fn();
    const dispose = createRoot((d) => {
      dismissOnPressOutside(() => [panel], dismiss);
      return d;
    });
    dispose();
    press(outside);
    expect(dismiss).not.toHaveBeenCalled();
  });
});

describe("dismissOnEscape", () => {
  it("dismisses on Escape anywhere, and keeps the key from doing anything else", () => {
    const dismiss = vi.fn();
    const dispose = createRoot((d) => {
      dismissOnEscape(dismiss);
      return d;
    });
    expect(key("Enter").defaultPrevented).toBe(false);
    expect(dismiss).not.toHaveBeenCalled();
    const pressed = key("Escape");
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(pressed.defaultPrevented).toBe(true);
    dispose();
    key("Escape");
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it("lets the key on to the page's own Escape", () => {
    const page = vi.fn();
    document.addEventListener("keydown", page);
    const dispose = createRoot((d) => {
      dismissOnEscape(() => {});
      return d;
    });
    key("Escape");
    expect(page).toHaveBeenCalledTimes(1);
    dispose();
    document.removeEventListener("keydown", page);
  });
});
