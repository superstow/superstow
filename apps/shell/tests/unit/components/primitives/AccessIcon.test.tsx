import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { AccessIcon, iconKind } from "@/components/primitives/AccessIcon";

/** The silhouette path: the one that carries the fill and the outline. */
const shape = (svg: Element) => svg.querySelector("path") as SVGPathElement;

describe("AccessIcon", () => {
  it("draws a plain, silent outline when the row has no mark", () => {
    const { container } = render(() => <AccessIcon kind="folder" />);
    const svg = container.querySelector("svg") as SVGSVGElement;
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).not.toHaveAttribute("data-access-mark");
    expect(shape(svg)).toHaveAttribute("fill-opacity", "0");
    expect(shape(svg)).not.toHaveAttribute("stroke-dasharray");
  });

  it.each([
    ["shared", "0.3"],
    ["trusted", "1"],
  ] as const)("fills the icon for %s", (level, opacity) => {
    const { container } = render(() => <AccessIcon kind="note" level={level} />);
    expect(shape(container.querySelector("svg") as Element)).toHaveAttribute(
      "fill-opacity",
      opacity,
    );
  });

  it("dashes the outline of a private exception", () => {
    const { container } = render(() => <AccessIcon kind="note" level="private" />);
    const path = shape(container.querySelector("svg") as Element);
    expect(path).toHaveAttribute("fill-opacity", "0");
    expect(path).toHaveAttribute("stroke-dasharray");
  });

  it("names itself and dims when the level is inherited", () => {
    const { getByRole } = render(() => (
      <AccessIcon kind="folder" level="shared" inherited label="Shared, inherited" />
    ));
    const svg = getByRole("img", { name: "Shared, inherited" });
    expect(svg).toHaveAttribute("data-inherited");
    expect(svg.getAttribute("class")).toContain("text-fg-tertiary");
  });

  it("only dims a mark, never a plain icon", () => {
    const { container } = render(() => <AccessIcon kind="folder" inherited />);
    expect(container.querySelector("svg")?.getAttribute("class")).not.toContain("text-fg-tertiary");
  });

  it("maps a rule's kind to its icon", () => {
    expect(iconKind("folder")).toBe("folder");
    expect(iconKind("file")).toBe("note");
  });
});
