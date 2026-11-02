import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { AccessIcon, AccessLabel, iconKind } from "@/components/primitives/AccessIcon";

const SVG_NS = "http://www.w3.org/2000/svg";
const svgOf = (c: HTMLElement) => c.querySelector("svg") as SVGSVGElement;
/** The silhouette's fill layer: the first path outside the mask. */
const fill = (svg: Element) => svg.querySelector(":scope > path") as SVGPathElement;
/** The silhouette's outline: the second path outside the mask. */
const outline = (svg: Element) => svg.querySelectorAll(":scope > path")[1] as SVGPathElement;

describe("AccessIcon", () => {
  it("draws a plain outline in its row's colour when the row has no mark", () => {
    const { container } = render(() => <AccessIcon kind="folder" />);
    const svg = svgOf(container);
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).not.toHaveAttribute("data-access-mark");
    expect(svg.getAttribute("class")).not.toMatch(/text-fg-/);
    expect(fill(svg)).toHaveAttribute("fill-opacity", "0");
    expect(outline(svg)).not.toHaveAttribute("stroke-dasharray");
  });

  it("fills the icon softly for shared, keeping its inner lines", () => {
    const { container } = render(() => <AccessIcon kind="note" level="shared" />);
    const svg = svgOf(container);
    expect(fill(svg)).toHaveAttribute("fill-opacity", "0.4");
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(3);
    expect(svg.querySelector("mask")).toBeNull();
  });

  it("fills trusted solid and cuts the inner lines out of the fill", () => {
    const { container } = render(() => <AccessIcon kind="folder" level="trusted" />);
    const svg = svgOf(container);
    const mask = svg.querySelector("mask") as SVGMaskElement;
    expect(mask.namespaceURI).toBe(SVG_NS);
    expect(fill(svg)).toHaveAttribute("fill-opacity", "1");
    expect(fill(svg)).toHaveAttribute("mask", `url(#${mask.id})`);
    // The details are holes in the fill, not strokes drawn over it.
    expect(svg.querySelectorAll(":scope > path")).toHaveLength(2);
  });

  it("gives each trusted icon its own mask", () => {
    const { container } = render(() => (
      <>
        <AccessIcon kind="folder" level="trusted" />
        <AccessIcon kind="note" level="trusted" />
      </>
    ));
    const ids = [...container.querySelectorAll("mask")].map((m) => m.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("draws private as a plain outline with no fill, the same everywhere", () => {
    const { container } = render(() => <AccessIcon kind="note" level="private" />);
    const svg = container.querySelector("svg") as SVGSVGElement;
    expect(svg).toHaveAttribute("data-access-mark", "private");
    expect(outline(svg)).not.toHaveAttribute("stroke-dasharray");
    expect(svg.querySelector("[fill-opacity]")).toHaveAttribute("fill-opacity", "0");
  });

  it("is bright when set here and dim when inherited", () => {
    const own = render(() => <AccessIcon kind="folder" level="shared" class="icon-sm" />);
    expect(svgOf(own.container).getAttribute("class")).toBe("icon-sm text-fg-secondary");
    const inherited = render(() => <AccessIcon kind="folder" level="shared" inherited />);
    const svg = svgOf(inherited.container);
    expect(svg.getAttribute("class")).toContain("text-fg-tertiary");
    expect(svg).toHaveAttribute("data-inherited");
  });

  it("shows its words on hover through an SVG title", () => {
    const { container } = render(() => (
      <AccessIcon kind="note" level="shared" title="Shared, set here" />
    ));
    const title = container.querySelector("title") as Element;
    expect(title.namespaceURI).toBe(SVG_NS);
    expect(title.textContent).toBe("Shared, set here");
  });

  it("maps a rule's kind to its icon", () => {
    expect(iconKind("folder")).toBe("folder");
    expect(iconKind("file")).toBe("note");
  });
});

describe("AccessLabel", () => {
  it("speaks the mark's words", () => {
    const { getByRole } = render(() => (
      <AccessLabel
        mark={{ level: "shared", inherited: true, where: "inherited", label: "Shared, inherited" }}
      />
    ));
    const label = getByRole("img", { name: "Shared, inherited" });
    expect(label).toHaveClass("sr-only");
    expect(label).toHaveAttribute("data-inherited");
  });

  it("says nothing without a mark", () => {
    const { container } = render(() => <AccessLabel mark={null} />);
    expect(container.innerHTML).toBe("");
  });
});
