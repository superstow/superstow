import { createRoot, createSignal } from "solid-js";
import { describe, expect, it } from "vitest";
import { createListNav, type ListNav } from "@/lib/ui/list-nav";

function arrow(key: string): KeyboardEvent {
  return new KeyboardEvent("keydown", { key, cancelable: true });
}

function withNav(count: number, wrap?: boolean) {
  const [n, setN] = createSignal(count);
  let nav: ListNav | undefined;
  const dispose = createRoot((d) => {
    nav = createListNav(n, wrap === undefined ? {} : { wrap });
    return d;
  });
  return { nav: nav as ListNav, setCount: setN, dispose };
}

describe("createListNav", () => {
  it("starts on the first row and moves with Up and Down, taking those keys", () => {
    const { nav, dispose } = withNav(3);
    expect(nav.active()).toBe(0);
    const down = arrow("ArrowDown");
    expect(nav.key(down)).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    expect(nav.active()).toBe(1);
    expect(nav.key(arrow("ArrowUp"))).toBe(true);
    expect(nav.active()).toBe(0);
    dispose();
  });

  it("leaves every other key alone", () => {
    const { nav, dispose } = withNav(3);
    const enter = arrow("Enter");
    expect(nav.key(enter)).toBe(false);
    expect(enter.defaultPrevented).toBe(false);
    expect(nav.active()).toBe(0);
    dispose();
  });

  it("wraps past either end by default", () => {
    const { nav, dispose } = withNav(3);
    nav.key(arrow("ArrowUp"));
    expect(nav.active()).toBe(2);
    nav.key(arrow("ArrowDown"));
    expect(nav.active()).toBe(0);
    dispose();
  });

  it("stops at either end when it does not wrap", () => {
    const { nav, dispose } = withNav(3, false);
    nav.key(arrow("ArrowUp"));
    expect(nav.active()).toBe(0);
    nav.pick(2);
    nav.key(arrow("ArrowDown"));
    expect(nav.active()).toBe(2);
    dispose();
  });

  it("takes the keys of an empty list without moving", () => {
    const { nav, dispose } = withNav(0);
    const down = arrow("ArrowDown");
    expect(nav.key(down)).toBe(true);
    expect(down.defaultPrevented).toBe(true);
    expect(nav.active()).toBe(0);
    dispose();
  });

  it("keeps the highlight on a row that is there when the list gets shorter", () => {
    const { nav, setCount, dispose } = withNav(5);
    nav.pick(4);
    setCount(2);
    expect(nav.active()).toBe(1);
    nav.reset();
    expect(nav.active()).toBe(0);
    dispose();
  });
});
