import type { ArmedAction } from "@/lib/ui/armed-action";
import { Button } from "./Button";

type ArmedButtonProps = {
  /** The row action from `createArmedAction`. */
  readonly action: Pick<ArmedAction<unknown>, "armedId" | "pendingId" | "click">;
  /** This row's id in that action. */
  readonly id: string;
  /** The variant at rest; armed is always danger. Default secondary. */
  readonly idleVariant?: "secondary" | "ghost";
  /** At rest, e.g. "Disconnect". */
  readonly label: string;
  /** Asking for the second click, e.g. "Confirm". */
  readonly armedLabel: string;
  /** While the action runs, e.g. "Disconnecting…". */
  readonly pendingLabel: string;
};

/**
 * The small button for one row's two-click destructive action: the first
 * click arms it (danger, `armedLabel`), the second runs it, and it is
 * disabled with `pendingLabel` while that runs.
 */
export function ArmedButton(props: ArmedButtonProps) {
  const armed = () => props.action.armedId() === props.id;
  const pending = () => props.action.pendingId() === props.id;
  return (
    <Button
      variant={armed() ? "danger" : (props.idleVariant ?? "secondary")}
      size="sm"
      disabled={pending()}
      onClick={() => props.action.click(props.id)}
    >
      {pending() ? props.pendingLabel : armed() ? props.armedLabel : props.label}
    </Button>
  );
}
