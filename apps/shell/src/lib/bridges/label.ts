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

const FORMAT_MARKS = /\p{Cf}/gu;

/** A bridge's name inside a sentence, as the server's notifications show it. An
 *  agent chooses its bridge's name, so invisible format characters go and runs
 *  of white space become one space: it cannot reorder or hide the words around
 *  it. Null when nothing is left. */
export function bridgeNameInText(label: string): string | null {
  return label.replace(FORMAT_MARKS, "").replace(/\s+/g, " ").trim() || null;
}

/** What a bridge is called when its name is not known: the list of bridges
 *  has not loaded, would not load, or does not hold it. The one phrase every
 *  surface uses. */
export const UNKNOWN_BRIDGE = "a bridge";

/** `UNKNOWN_BRIDGE` where it opens a sentence or a line. Only the stand-in is
 *  ever re-cased: a name the person gave stays as they typed it, whatever it
 *  reads like. */
export const UNKNOWN_BRIDGE_OPENING = "A bridge";
