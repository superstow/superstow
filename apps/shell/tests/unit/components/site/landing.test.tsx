/**
 * The landing page's story: the rolling headline holds still for anyone who
 * asked for less motion, and the step buttons move the stage's demo.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeroDrum } from "@/components/site/landing/HeroDrum";
import { LandingStory } from "@/components/site/landing/LandingStory";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete document.documentElement.dataset.reduceMotion;
});

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: reduce && query.includes("reduce"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

const track = () => document.querySelector(".hero-drum__track") as HTMLElement;

describe("HeroDrum", () => {
  it("says 'your agents.' to screen readers and hides the rolling words", () => {
    render(() => <HeroDrum />);
    expect(screen.getByText("your agents.", { selector: ".sr-only" })).toBeInTheDocument();
    expect(document.querySelector(".hero-drum")).toHaveAttribute("aria-hidden", "true");
  });

  it("holds still on 'your agents.' with reduced motion", () => {
    vi.useFakeTimers();
    stubReducedMotion(true);
    render(() => <HeroDrum />);
    const at = track().style.transform;
    vi.advanceTimersByTime(10_000);
    expect(track().style.transform).toBe(at);
    expect(at).not.toBe("translateY(-0em)");
  });

  it("holds still with the app's own reduce-motion setting", () => {
    vi.useFakeTimers();
    stubReducedMotion(false);
    document.documentElement.dataset.reduceMotion = "always";
    render(() => <HeroDrum />);
    const at = track().style.transform;
    vi.advanceTimersByTime(10_000);
    expect(track().style.transform).toBe(at);
  });

  it("otherwise rolls forward a word at a time", () => {
    vi.useFakeTimers();
    stubReducedMotion(false);
    render(() => <HeroDrum />);
    expect(track().style.transform).toBe("translateY(-0em)");
    vi.advanceTimersByTime(2200);
    expect(track().style.transform).not.toBe("translateY(-0em)");
  });
});

describe("LandingStory", () => {
  it("the step buttons move the stage's demo to that step", async () => {
    const history = createMemoryHistory();
    history.set({ value: "/" });
    render(() => (
      <MemoryRouter history={history}>
        <Route path="*" component={LandingStory} />
      </MemoryRouter>
    ));
    const steps = screen.getByRole("group", { name: "Show a step in the demo" });
    const proposed = within(steps).getByRole("button", { name: /Proposed/ });
    expect(proposed).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(proposed);
    expect(proposed).toHaveAttribute("aria-pressed", "true");
    // The stage's demo (the phone previews have their own) now shows the
    // agent's proposal.
    await screen.findAllByTestId("app-demo");
    const stage = document.querySelector(".landing-story__stage") as HTMLElement;
    expect(await within(stage).findByTestId("note-proposal")).toBeInTheDocument();
  });
});
