/**
 * The context menu has to fit the window it opens in.
 *
 * It used to place itself against an estimate of its own height that was
 * capped at a few hundred pixels, so a note's menu (about fourteen items,
 * much taller than the estimate) opened low in the explorer ran off the
 * bottom of the window, taking its last item, Move to trash, with it. These
 * pin the replacement: the menu is measured once it is on the page, moved up
 * when there is no room below the click, kept inside the window sideways,
 * and capped at the window's height so a menu taller than the window
 * scrolls instead of being cut off.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ContextMenu, type ContextMenuItem, fitMenu } from "@/components/primitives/ContextMenu";

const VIEW = { width: 1000, height: 700 };

function items(n: number): ContextMenuItem[] {
  return Array.from({ length: n }, (_, i) => ({ label: `Item ${i + 1}`, onSelect: () => {} }));
}

function rect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("fitMenu", () => {
  it("opens at the click point when the menu fits below and to the right", () => {
    expect(fitMenu({ x: 100, y: 100 }, { width: 200, height: 300 }, VIEW)).toEqual({
      left: 100,
      top: 100,
    });
  });

  it("opens upwards from the click point when there is no room below", () => {
    // 500 + 300 runs past 700, and 500 - 300 still clears the top margin.
    expect(fitMenu({ x: 100, y: 500 }, { width: 200, height: 300 }, VIEW).top).toBe(200);
  });

  it("sits against the bottom edge when it fits neither below nor above the click", () => {
    // 350 + 500 runs past 700, 350 - 500 is above the window.
    expect(fitMenu({ x: 100, y: 350 }, { width: 200, height: 500 }, VIEW).top).toBe(700 - 8 - 500);
  });

  it("pins to the top margin when the menu is taller than the window", () => {
    expect(fitMenu({ x: 100, y: 600 }, { width: 200, height: 900 }, VIEW).top).toBe(8);
  });

  it("moves left to stay inside the window, but never past the left margin", () => {
    expect(fitMenu({ x: 900, y: 100 }, { width: 200, height: 100 }, VIEW).left).toBe(
      1000 - 8 - 200,
    );
    expect(fitMenu({ x: 900, y: 100 }, { width: 1200, height: 100 }, VIEW).left).toBe(8);
  });

  it("keeps a click inside the margin off the very edge", () => {
    expect(fitMenu({ x: 2, y: 3 }, { width: 200, height: 100 }, VIEW)).toEqual({ left: 8, top: 8 });
  });

  it("stays inside the window when the click point is below and right of it", () => {
    // A menu opened low in a taller window, re-placed after the window shrank:
    // the old click point (y 650) is now below a 400px window, and opening
    // upwards from it (650 - 300 = 350) would leave the bottom off-screen.
    const small = { width: 600, height: 400 };
    expect(fitMenu({ x: 900, y: 650 }, { width: 200, height: 300 }, small)).toEqual({
      left: 600 - 8 - 200,
      top: 400 - 8 - 300,
    });
  });

  it("still pins to the top margin when the click is below a window shorter than the menu", () => {
    const small = { width: 600, height: 400 };
    expect(fitMenu({ x: 100, y: 650 }, { width: 200, height: 500 }, small).top).toBe(8);
  });
});

describe("ContextMenu", () => {
  let menuSize = { width: 200, height: 600 };
  // jsdom's own window size, put back after each test so the 1000x700 window
  // these tests set does not outlive them.
  let savedSize: Record<"innerWidth" | "innerHeight", PropertyDescriptor | undefined>;

  beforeEach(() => {
    savedSize = {
      innerWidth: Object.getOwnPropertyDescriptor(window, "innerWidth"),
      innerHeight: Object.getOwnPropertyDescriptor(window, "innerHeight"),
    };
    Object.defineProperty(window, "innerWidth", { configurable: true, value: VIEW.width });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: VIEW.height });
    // jsdom lays nothing out, so the menu reports the size a browser would.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.testid === "context-menu"
        ? rect(menuSize.width, menuSize.height)
        : rect(0, 0);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ["innerWidth", "innerHeight"] as const) {
      const saved = savedSize[key];
      if (saved) Object.defineProperty(window, key, saved);
      else delete (window as Partial<Window>)[key];
    }
    menuSize = { width: 200, height: 600 };
  });

  it("measures itself and moves up so a tall menu opened low stays in the window", () => {
    // Fourteen items, as a note's menu has. The old estimate (capped at 360px)
    // put the top at 332, so the bottom 232px ran past the window.
    render(() => <ContextMenu x={300} y={500} items={items(14)} onClose={() => {}} />);
    const menu = screen.getByTestId("context-menu");
    const top = Number.parseFloat(menu.style.top);
    expect(top + menuSize.height).toBeLessThanOrEqual(VIEW.height - 8);
    expect(top).toBe(VIEW.height - 8 - menuSize.height);
  });

  it("opens up from the click when there is room above but not below", () => {
    menuSize = { width: 200, height: 300 };
    render(() => <ContextMenu x={300} y={500} items={items(6)} onClose={() => {}} />);
    const menu = screen.getByTestId("context-menu");
    expect(Number.parseFloat(menu.style.top)).toBe(500 - 300);
  });

  it("re-measures when its items change while it is open", () => {
    menuSize = { width: 200, height: 100 };
    const [list, setList] = createSignal(items(3));
    render(() => <ContextMenu x={300} y={500} items={list()} onClose={() => {}} />);
    const menu = screen.getByTestId("context-menu");
    expect(Number.parseFloat(menu.style.top)).toBe(500);
    menuSize = { width: 200, height: 300 };
    setList(items(9));
    expect(Number.parseFloat(menu.style.top)).toBe(500 - 300);
  });

  it("stops listening for window resizes once it closes", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = render(() => (
      <ContextMenu x={300} y={100} items={items(3)} onClose={() => {}} />
    ));
    const onResize = add.mock.calls.find(([type]) => type === "resize")?.[1];
    expect(onResize).toBeTypeOf("function");
    unmount();
    expect(remove).toHaveBeenCalledWith("resize", onResize);
  });

  it("pads its sides so a focused item's outline is not clipped by the scroll box", () => {
    // The menu scrolls, which clips anything drawn outside it on both axes. An
    // item's keyboard focus outline sits 4px outside the item (2px offset plus
    // 2px width), so the menu keeps 4px of padding all round.
    render(() => <ContextMenu x={300} y={100} items={items(3)} onClose={() => {}} />);
    expect(screen.getByTestId("context-menu").classList).toContain("p-1");
  });

  it("is capped at the window's height and scrolls when it is taller", () => {
    render(() => <ContextMenu x={300} y={500} items={items(14)} onClose={() => {}} />);
    const menu = screen.getByTestId("context-menu");
    expect(menu.style.maxHeight).toBe("calc(100dvh - 16px)");
    expect(menu.className).toContain("overflow-y-auto");
  });

  it("keeps its measured width inside the window when opened near the right edge", () => {
    menuSize = { width: 260, height: 100 };
    render(() => <ContextMenu x={900} y={100} items={items(2)} onClose={() => {}} />);
    const menu = screen.getByTestId("context-menu");
    expect(Number.parseFloat(menu.style.left)).toBe(VIEW.width - 8 - 260);
  });

  it("re-measures when the window is resized", () => {
    menuSize = { width: 200, height: 100 };
    render(() => <ContextMenu x={300} y={100} items={items(3)} onClose={() => {}} />);
    const menu = screen.getByTestId("context-menu");
    expect(Number.parseFloat(menu.style.top)).toBe(100);
    menuSize = { width: 200, height: 650 };
    fireEvent(window, new Event("resize"));
    expect(Number.parseFloat(menu.style.top)).toBe(VIEW.height - 8 - 650);
  });

  it("scrolls the item the arrow keys move to into view", async () => {
    const scrolled: string[] = [];
    // jsdom has no scrollIntoView; put one in for this test and take it out after.
    const had = Object.hasOwn(Element.prototype, "scrollIntoView");
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? "");
    };
    onTestFinished(() => {
      if (had) Element.prototype.scrollIntoView = original;
      else delete (Element.prototype as Partial<Element>).scrollIntoView;
    });
    render(() => <ContextMenu x={300} y={100} items={items(3)} onClose={() => {}} />);
    await Promise.resolve();
    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(document.activeElement?.textContent).toBe("Item 3");
    expect(scrolled.at(-1)).toBe("Item 3");
  });
});
