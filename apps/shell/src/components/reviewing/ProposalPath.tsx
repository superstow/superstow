import { mixesDirections } from "@/lib/diff/hidden";
import { DirectionMark, showText } from "./hidden-marks";

/** An agent's path, with its hidden characters marked, apart from the text
 *  around it, and marked when its words may show out of saved order. */
export function ProposalPath(props: { text: string }) {
  return (
    <>
      {mixesDirections(props.text) && <DirectionMark />}
      <bdi>{showText(props.text)}</bdi>
    </>
  );
}
