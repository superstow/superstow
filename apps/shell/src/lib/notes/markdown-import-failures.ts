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

/** How `applyImport` marks a note that imported but whose links did not. */
const LINKS_NOT_SET = "links not set: ";

/** What each browser's fetch says when the request never reached a server. */
const NETWORK =
  /failed to fetch|load failed|networkerror|network request failed|network connection was lost|internet connection appears to be offline|offline/i;
const TIMEOUT = /^the server took too long to answer/i;
/** A non-JSON error response, which the API client reports by status alone. */
const BARE_STATUS = /^HTTP (\d{3})$/;
const LOCKED = /^vault is locked$/i;

/** Parts of a message that name one note rather than the cause. */
const SPECIFICS = [
  /\([^)]*\)/g, // "(/notes/abc)", "(got 3 values)"
  // A quoted name or value; an apostrophe inside a word ("can't") is not a quote.
  /"[^"]*"|(?<!\w)'[^']*'(?!\w)|`[^`]*`/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, // an id
];

/**
 * A short, plain label for why a note failed, the same for every note that
 * failed the same way. A link failure is its own group, "links not set" with
 * the cause: the note is in, only its links are not, and that is worth
 * telling apart.
 */
export function failureReason(message: string): string {
  if (message.startsWith(LINKS_NOT_SET)) {
    return `links not set (${plainReason(message.slice(LINKS_NOT_SET.length))})`;
  }
  return plainReason(message);
}

function plainReason(message: string): string {
  const text = message.trim();
  if (NETWORK.test(text)) return "could not reach the server";
  if (TIMEOUT.test(text)) return "the server took too long to answer";
  if (LOCKED.test(text)) return "your notes were locked";
  const status = BARE_STATUS.exec(text)?.[1];
  if (status !== undefined) {
    return status === "413" ? "too large to upload" : `the server answered ${status}`;
  }
  let reason = text;
  for (const pattern of SPECIFICS) reason = reason.replace(pattern, "");
  reason = reason
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;])/g, "$1") // the space a removed piece left before punctuation
    .trim()
    .replace(/[.:;,]+$/, "");
  if (reason === "") return "unknown error";
  // The label follows a count ("3 note is over quota"), so a sentence's
  // capital goes; an acronym ("JSON ...") keeps its case.
  return /^[A-Z][a-z]/.test(reason) ? reason.charAt(0).toLowerCase() + reason.slice(1) : reason;
}

/** One group per cause, the largest first; ties keep the order first seen. */
export function groupFailures(failures: ReadonlyArray<ImportFailure>): FailureGroup[] {
  const counts = new Map<string, number>();
  for (const f of failures) {
    const reason = failureReason(f.message);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  // Array.prototype.sort is stable, so equal counts stay in insertion order.
  return [...counts]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);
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
