/**
 * The landing page's story: the rolling headline holds still for anyone who
 * asked for less motion, and the step buttons move the stage's demo.
 */

import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HeroDrum } from "@/components/site/landing/HeroDrum";
import { LandingStory } from "@/components/site/landing/LandingStory";
import { renderRouted } from "../../../support/router";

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
  it("the hero's promise holds for trusted folders, where agents write without asking", () => {
    renderRouted(LandingStory, "/");
    const hero = screen.getByRole("region", { name: /A vault for you/ });
    expect(
      within(hero).getByText(
        "One memory for all your AI tools. Your agents read only what you share, and ask before they write, unless you trust them to.",
      ),
    ).toBeInTheDocument();
  });

  it("the hero says in one line why it was built", () => {
    renderRouted(LandingStory, "/");
    const hero = screen.getByRole("region", { name: /A vault for you/ });
    expect(
      within(hero).getByText(
        "Built by a developer who wanted one memory for every AI tool, and a say in what each one sees.",
      ),
    ).toBeInTheDocument();
  });

  it("the step buttons move the stage's demo to that step", async () => {
    renderRouted(LandingStory, "/");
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
