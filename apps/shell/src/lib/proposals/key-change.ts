/** What `doing` (a disconnect, a re-secure) does to `count` waiting
 *  proposals' Undo, said before it is done; null when there are none. A
 *  change of the shared key leaves a proposal sealed under the old one with
 *  no Undo once it is accepted or discarded, and a move cannot be accepted at
 *  all. Count them with `useUndoLostOnKeyChange`. */
export function keyChangeWarning(doing: string, count: number): string | null {
  if (count === 0) return null;
  const which =
    count === 1 ? "the proposal waiting for review" : `the ${count} proposals waiting for review`;
  return `${doing} changes the shared key, so accepting or discarding ${which} can't be undone after. A waiting move can no longer be accepted.`;
}
