/**
 * Identifier formatters. Display-only — the stored value is always the full id.
 */

const SESSION_ID_DISPLAY_CHARS = 8;

/**
 * Shorten an agent-minted session id for inline display. The id is opaque and
 * agent-controlled, so the meta rows show a stable prefix rather than letting
 * an arbitrary-length string wrap the line.
 */
export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, SESSION_ID_DISPLAY_CHARS);
}
