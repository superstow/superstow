import { afterEach, describe, expect, it, vi } from "vitest";
import { revealHash } from "@/lib/ui/reveal-hash";

const rect = (top: number) => ({ top }) as DOMRect;

describe("revealHash", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("waits for the element, then scrolls only the container that scrolls", async () => {
    document.body.innerHTML = `
      <div id="frame" style="overflow: hidden">
        <div id="scroller" style="overflow-y: auto"><div id="slot"></div></div>
      </div>`;
    const frame = document.getElementById("frame") as HTMLElement;
    const scroller = document.getElementById("scroller") as HTMLElement;
    const scrollTo = vi.fn();
    scroller.scrollTo = scrollTo as never;
    frame.scrollTo = vi.fn() as never;
    scroller.getBoundingClientRect = () => rect(40);
    // jsdom has no layout: say the scroller has more content than room.
    Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
    Object.defineProperty(scroller, "clientHeight", { value: 800 });

    revealHash("#plan");
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(scrollTo).not.toHaveBeenCalled();

    // The section arrives later, as a card does once its data loads.
    const target = document.createElement("div");
    target.id = "plan";
    target.getClientRects = () => [rect(0)] as unknown as DOMRectList;
    target.getBoundingClientRect = () => rect(540);
    document.getElementById("slot")?.append(target);

    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ top: 500 }));
    expect(frame.scrollTo).not.toHaveBeenCalled();
  });

  it("stops waiting when cancelled", async () => {
    const stop = revealHash("#never");
    stop();
    expect(document.getElementById("never")).toBeNull();
  });
});
