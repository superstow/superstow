import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachLongPress } from "@/lib/ui/long-press";

// jsdom has no PointerEvent; a MouseEvent with the pointer fields is enough.
function pointer(type: string, pointerType: string, x = 10, y = 10): Event {
  const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
  Object.defineProperty(e, "pointerType", { value: pointerType });
  return e;
}

describe("attachLongPress", () => {
  let el: HTMLButtonElement;
  let menus: MouseEvent[];
  let clicks: number;

  beforeEach(() => {
    vi.useFakeTimers();
    el = document.createElement("button");
    document.body.append(el);
    attachLongPress(el);
    menus = [];
    clicks = 0;
    el.addEventListener("contextmenu", (e) => menus.push(e));
    el.addEventListener("click", () => clicks++);
  });

  afterEach(() => {
    vi.useRealTimers();
    el.remove();
  });

  it("opens the menu after a touch is held, and swallows the click that ends it", () => {
    el.dispatchEvent(pointer("pointerdown", "touch", 30, 40));
    vi.advanceTimersByTime(600);
    expect(menus).toHaveLength(1);
    expect([menus[0]?.clientX, menus[0]?.clientY]).toEqual([30, 40]);
    el.dispatchEvent(pointer("pointerup", "touch"));
    el.click();
    expect(clicks).toBe(0);
    // The next ordinary tap clicks as normal.
    el.click();
    expect(clicks).toBe(1);
  });

  it("does nothing for a quick tap, a scroll, or a mouse", () => {
    el.dispatchEvent(pointer("pointerdown", "touch"));
    vi.advanceTimersByTime(200);
    el.dispatchEvent(pointer("pointerup", "touch"));
    el.dispatchEvent(pointer("pointerdown", "touch", 10, 10));
    el.dispatchEvent(pointer("pointermove", "touch", 10, 60));
    el.dispatchEvent(pointer("pointerdown", "mouse"));
    vi.advanceTimersByTime(1000);
    expect(menus).toHaveLength(0);
  });
});
