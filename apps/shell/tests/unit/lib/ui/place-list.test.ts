/**
 * Where the link suggestions list goes: under the caret, or over it when there
 * is more room there, inside the 16px gutters of what can be seen. With an
 * on-screen keyboard up only part of the page can be seen (the visual
 * viewport), while a fixed element is still placed against the whole page.
 */

import type { JSX } from "solid-js";
import { describe, expect, it } from "vitest";
import { placeList, type Visible } from "@/lib/ui/place-list";

/** The page's height, without a keyboard. */
const PAGE = 800;

/** Where the list's edges land on the page, from its style. */
function box(style: JSX.CSSProperties) {
  const px = (v: unknown) => Number.parseFloat(String(v));
  const maxHeight = px(style["max-height"]);
  const left = px(style.left);
  const width = px(style.width);
  if (style.bottom !== undefined) {
    const bottom = PAGE - px(style.bottom);
    return { left, width, top: bottom - maxHeight, bottom, up: true };
  }
  const top = px(style.top);
  const up = String(style.transform ?? "").includes("-100%");
  return up
    ? { left, width, top: top - maxHeight, bottom: top, up }
    : { left, width, top, bottom: top + maxHeight, up };
}

const whole: Visible = { left: 0, top: 0, width: 390, height: PAGE };

describe("placeList", () => {
  it("hangs under the caret when there is room", () => {
    const got = box(placeList({ left: 40, top: 100, bottom: 120 }, whole));
    expect(got).toMatchObject({ up: false, top: 124, left: 40, width: 320 });
    expect(got.bottom).toBeLessThanOrEqual(PAGE - 16);
  });

  it("goes over the caret near the bottom, its edge just above it", () => {
    const got = box(placeList({ left: 40, top: 700, bottom: 720 }, whole));
    expect(got.up).toBe(true);
    expect(got.bottom).toBe(696);
    expect(got.top).toBeGreaterThanOrEqual(16);
  });

  it("stays inside the gutters at phone width", () => {
    const got = box(placeList({ left: 300, top: 100, bottom: 120 }, { ...whole, width: 320 }));
    expect(got.width).toBe(288);
    expect(got.left).toBe(16);
  });

  it("goes over the caret, next to it, when a keyboard covers the page's foot", () => {
    // The keyboard leaves the top 450px of an 800px page to be seen.
    const keyboard: Visible = { left: 0, top: 0, width: 390, height: 450 };
    const got = box(placeList({ left: 40, top: 400, bottom: 420 }, keyboard));
    expect(got.up).toBe(true);
    expect(got.bottom).toBe(396);
    expect(got.top).toBeGreaterThanOrEqual(16);
  });

  it("measures room in the part of the page scrolled into view", () => {
    // The page's 300..750 can be seen: the caret at 500 has 230px under it.
    const scrolled: Visible = { left: 0, top: 300, width: 390, height: 450 };
    const got = box(placeList({ left: 40, top: 500, bottom: 520 }, scrolled));
    expect(got.up).toBe(false);
    expect(got.top).toBe(524);
    expect(got.bottom).toBeLessThanOrEqual(300 + 450 - 16);
    // And above it, only what is in view counts.
    const high = box(placeList({ left: 40, top: 700, bottom: 720 }, scrolled));
    expect(high.up).toBe(true);
    expect(high.bottom).toBe(696);
    expect(high.top).toBeGreaterThanOrEqual(300 + 16);
  });

  it("keeps to the gutters of a zoomed-in view", () => {
    const zoomed: Visible = { left: 200, top: 0, width: 300, height: PAGE };
    const got = box(placeList({ left: 100, top: 100, bottom: 120 }, zoomed));
    expect(got.width).toBe(268);
    expect(got.left).toBe(216);
  });
});
