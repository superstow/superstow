import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { Wordmark } from "@/components/primitives/Wordmark";

describe("Wordmark", () => {
  it("renders the brand text", () => {
    const { container } = render(() => <Wordmark />);
    const root = container.querySelector('[data-component="wordmark"]');
    expect(root).toHaveTextContent("Superstow");
  });

  it("renders the rs monogram", () => {
    const { container } = render(() => <Wordmark variant="monogram" />);
    const root = container.querySelector('[data-component="wordmark"]');
    expect(root).toHaveTextContent("rs");
  });

  it("applies size prop as inline font-size", () => {
    const { container } = render(() => <Wordmark size={48} />);
    const w = container.querySelector('[data-component="wordmark"]') as HTMLElement;
    expect(w.style.fontSize).toBe("48px");
  });

  it("defaults to 24px", () => {
    const { container } = render(() => <Wordmark />);
    const w = container.querySelector('[data-component="wordmark"]') as HTMLElement;
    expect(w.style.fontSize).toBe("24px");
  });
});
