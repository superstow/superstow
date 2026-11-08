import brain from "@/assets/brand/brain.svg";
import brainLight from "@/assets/brand/brain-light.svg";

type BrainmarkProps = {
  /** Rendered height in pixels. Width follows the mark's 1.1 : 1 viewBox. */
  size?: number;
  class?: string;
};

/**
 * The four-fold brain mark, the pictorial half of the brand identity: four
 * folded paper sheets in flat fills. One shape, two tone sets: the cream set
 * for dark canvases and a deeper set for light ones, where cream would
 * vanish into the paper. Both are rendered and the active theme shows one
 * (global.css, [data-brainmark]), so the swap needs no JavaScript and the
 * server render is already right.
 *
 * The SVGs are copied from brand/source/ by scripts/build-brand.py into
 * src/assets/brand/ — never edited by hand.
 */
export function Brainmark(props: BrainmarkProps) {
  const style = () => ({ height: `${props.size ?? 20}px`, width: "auto" });
  return (
    <span
      data-component="brainmark"
      class={`inline-block leading-none ${props.class ?? ""}`}
      aria-hidden="true"
    >
      <img data-brainmark="dark" src={brain} alt="" style={style()} />
      <img data-brainmark="light" src={brainLight} alt="" style={style()} />
    </span>
  );
}
