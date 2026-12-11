// The changed-note dialog's Edit first hands the review editor one proposal to
// merge against the note as it is now. Held in this page's memory only, so no
// link, bookmark or reload can carry it: an editor reached any other way accepts
// against what the agent read, and a change made since raises the dialog.
let merging: string | null = null;

/** Edit first: open `proposalId` to merge against the note's current text. */
export function openForMerge(proposalId: string): void {
  merging = proposalId;
}

/** Whether `proposalId` was opened by Edit first. Taken once, whatever the answer. */
export function takeMerge(proposalId: string): boolean {
  const yes = merging === proposalId;
  merging = null;
  return yes;
}
