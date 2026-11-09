import type { LeftNote } from "@/lib/transport";

/** What the person is told when a discard leaves a note an earlier accept made. */
export function leftNoteMessage(left: LeftNote): string {
  const at = left.path ? `, at ${left.path}` : "";
  return `The note an earlier accept of this proposal made is still in your notes${at}. Delete it if you do not want it.`;
}

// The review editor leaves for the queue once a discard lands, so what it has to
// say is shown there.
let carried: string | null = null;

/** Hand a notice to the queue the review editor is leaving for. */
export function carryToQueue(message: string): void {
  carried = message;
}

/** The notice the review editor left, once. */
export function takeCarried(): string | null {
  const message = carried;
  carried = null;
  return message;
}
