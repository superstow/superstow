/**
 * Callout type → visual group. Callout types map onto superstow's existing
 * semantic colours (accent / success / warning / danger / neutral) rather than
 * introducing new hues. An unknown or plugin-defined type falls back to the
 * neutral group so a foreign vault still renders sensibly instead of breaking.
 */

export type CalloutGroup = "note" | "success" | "warning" | "danger" | "neutral";

const GROUP_BY_TYPE: Readonly<Record<string, CalloutGroup>> = {
  note: "note",
  info: "note",
  todo: "note",
  important: "note",
  tip: "success",
  hint: "success",
  success: "success",
  check: "success",
  done: "success",
  warning: "warning",
  caution: "warning",
  attention: "warning",
  danger: "danger",
  error: "danger",
  bug: "danger",
  failure: "danger",
  fail: "danger",
  missing: "danger",
  quote: "neutral",
  cite: "neutral",
  example: "neutral",
  abstract: "neutral",
  summary: "neutral",
  tldr: "neutral",
  question: "neutral",
  faq: "neutral",
};

/** The visual group for a callout type (lowercased); neutral for unknown types. */
export function calloutGroup(type: string): CalloutGroup {
  return GROUP_BY_TYPE[type.toLowerCase()] ?? "neutral";
}

/** The default callout title when the source gives none: the capitalised type. */
export function calloutTitle(type: string): string {
  return type.charAt(0).toUpperCase() + type.slice(1);
}
