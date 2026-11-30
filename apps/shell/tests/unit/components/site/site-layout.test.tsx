/**
 * The public pages' frame: it offers the way in, or the way back to an open
 * vault, without loading the transport and its crypto.
 */

import { screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SiteLayout } from "@/components/site/SiteLayout";
import { mirrorOpenState } from "@/lib/transport/open-flag";
import { renderRouted } from "../../../support/router";

// If the frame imports either of these, the import itself fails the file.
vi.mock("@/lib/transport", () => {
  throw new Error("the site frame imported the transport");
});
vi.mock("@/lib/transport/singleton", () => {
  throw new Error("the site frame imported the transport");
});

// Stands in for the transport, which the frame never sees.
const [unlocked, setUnlocked] = createSignal(false);
const stopMirror = mirrorOpenState({ isUnlocked: unlocked });
afterEach(() => setUnlocked(false));
afterAll(() => stopMirror());

function renderFrame(path = "/") {
  renderRouted(() => <SiteLayout>page</SiteLayout>, path);
}

describe("SiteLayout", () => {
  it("offers sign-in and sign-up while the vault is closed", () => {
    renderFrame();
    expect(screen.getAllByRole("link", { name: "Sign in" })[0]).toHaveAttribute("href", "/signin");
    expect(screen.queryByRole("link", { name: "Open your vault" })).toBeNull();
  });

  it("offers the way back once the vault is open in this tab", () => {
    renderFrame();
    setUnlocked(true);
    expect(screen.getAllByRole("link", { name: "Open your vault" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("renders a page whose #hash is a malformed escape, scrolling nowhere", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame");
    try {
      expect(() => renderFrame("/security#%E0")).not.toThrow();
      expect(screen.getByRole("main")).toHaveTextContent("page");
      // A hash that names nothing never starts the wait for its element.
      expect(frame).not.toHaveBeenCalled();
    } finally {
      frame.mockRestore();
    }
  });

  it("waits for the element a well-formed #hash names", () => {
    const frame = vi.spyOn(window, "requestAnimationFrame");
    try {
      renderFrame("/security#trust");
      expect(frame).toHaveBeenCalled();
    } finally {
      frame.mockRestore();
    }
  });
});
