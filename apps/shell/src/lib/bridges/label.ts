/**
 * The name a bridge is listed under, as the person types it when approving or
 * renaming one. The server holds it to the same rules; checking here first
 * lets the page say what is wrong before anything is sent.
 */

/** The longest name, in characters (code points, as the server counts them). */
export const BRIDGE_LABEL_MAX = 64;

const CONTROL = /\p{Cc}/u;

/** A typed name made ready to send: trimmed, or null when it cannot be one
 *  (empty, too long, or holding a line break or other control character). */
export function cleanBridgeLabel(typed: string): string | null {
  const label = typed.trim();
  const length = [...label].length;
  if (length === 0 || length > BRIDGE_LABEL_MAX || CONTROL.test(label)) return null;
  return label;
}

/** What is wrong with a typed name, for the line under its field, or null. */
export function bridgeLabelProblem(typed: string): string | null {
  if (cleanBridgeLabel(typed) !== null) return null;
  const label = typed.trim();
  if (label === "") return "Give the bridge a name.";
  if ([...label].length > BRIDGE_LABEL_MAX) {
    return `Keep the name to ${BRIDGE_LABEL_MAX} characters or fewer.`;
  }
  return "Keep the name to one line of plain text.";
}
