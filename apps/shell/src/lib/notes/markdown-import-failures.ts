/**
 * The import result's failure list, summarised for the person reading it.
 *
 * An import that loses the server fails every note the same way, so a real
 * vault can come back with a thousand or more rows that all say one thing.
 * The card leads with one line per cause (`groupFailures`), and keeps each
 * note's own message for its row and for the copied list.
 */

/** One thing that went wrong in an import, as `applyImport` reports it. */
export type ImportFailure = { readonly path: string; readonly message: string };

/** A cause and how many failures it covers. */
export type FailureGroup = { readonly reason: string; readonly count: number };

/**
 * One clause of the summary: a lead ("1,708 failed") and its causes. Failed
 * notes and notes imported without their links are separate clauses, so the
 * "failed" count matches the card's Failed tile.
 */
export type FailureClause = { readonly lead: string; readonly groups: FailureGroup[] };

/** How `applyImport` marks a note that imported but whose links did not. */
const LINKS_NOT_SET = "links not set: ";

/** What each browser's fetch says when the request never reached a server. */
const NETWORK =
  /failed to fetch|load failed|networkerror|network request failed|network connection was lost|internet connection appears to be offline|could not reach the server/i;
const TIMEOUT = /^the server took too long to answer/i;
/** A non-JSON error response, which the API client reports by status alone. */
const BARE_STATUS = /^HTTP (\d{3})$/;
/** The transport's locked error, and the sealed vault's own wording of it. */
const LOCKED = /^(the )?vault is locked$/i;

/** Parts of a message that name one note rather than the cause. */
const SPECIFICS = [
  /\([^)]*\)/g, // "(/notes/abc)", "(got 3 values)"
  // A quoted name or value; an apostrophe inside a word ("can't") is not a quote.
  /"[^"]*"|(?<!\w)'[^']*'(?!\w)|`[^`]*`/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // an id
];

/**
 * A short, plain label for why a note failed, the same for every note that
 * failed the same way. It follows a count ("3 timed out"), so every label
 * reads right for one note or many; a message the card does not know is
 * quoted, without the parts that name one note.
 */
export function failureReason(message: string): string {
  const text = message.trim();
  if (NETWORK.test(text)) return "could not reach the server";
  if (TIMEOUT.test(text)) return "timed out";
  if (LOCKED.test(text)) return "could not save while locked";
  const status = BARE_STATUS.exec(text)?.[1];
  if (status !== undefined) {
    return status === "413" ? "too large to upload" : `got error ${status} from the server`;
  }
  let reason = text;
  for (const pattern of SPECIFICS) reason = reason.replace(pattern, "");
  reason = reason
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;])/g, "$1") // the space a removed piece left before punctuation
    .trim()
    .replace(/[.:;,]+$/, "");
  return reason === "" ? "with an unknown error" : `with the error "${reason}"`;
}

/** One group per cause, the largest first; ties keep the order first seen. */
function groupReasons(messages: ReadonlyArray<string>): FailureGroup[] {
  const counts = new Map<string, number>();
  for (const message of messages) {
    const reason = failureReason(message);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  // Array.prototype.sort is stable, so equal counts stay in insertion order.
  return [...counts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * The summary, a clause for notes that failed and one for notes imported
 * without their links, each grouped by cause; a clause with nothing in it is
 * left out.
 */
export function summariseFailures(failures: ReadonlyArray<ImportFailure>): FailureClause[] {
  const failed: string[] = [];
  const unlinked: string[] = [];
  for (const f of failures) {
    if (f.message.startsWith(LINKS_NOT_SET)) unlinked.push(f.message.slice(LINKS_NOT_SET.length));
    else failed.push(f.message);
  }
  const clauses: FailureClause[] = [];
  if (failed.length > 0) {
    clauses.push({ lead: `${formatCount(failed.length)} failed`, groups: groupReasons(failed) });
  }
  if (unlinked.length > 0) {
    clauses.push({
      lead: `${formatCount(unlinked.length)} imported without links`,
      groups: groupReasons(unlinked),
    });
  }
  return clauses;
}

/** The whole list as plain text to keep: one line per note, path then message. */
export function failureListText(failures: ReadonlyArray<ImportFailure>): string {
  return failures.map((f) => `${f.path}: ${f.message}`).join("\n");
}

const counter = new Intl.NumberFormat("en");

/** "1,708": a count as the failure summary shows it. */
export function formatCount(n: number): string {
  return counter.format(n);
}
