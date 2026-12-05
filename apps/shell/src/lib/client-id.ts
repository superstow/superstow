/**
 * Per-tab client identifier. Sent as `x-client-id` on every request and in
 * the WebSocket `hello` frame so the server can exclude echoing a client its
 * own writes — the notes store subscribes to `note.updated` to reconcile
 * remote edits, and without origin exclusion every one of the client's own
 * saves would echo back and trigger a redundant refetch.
 *
 * Generated once per page load; not persisted, not shared across tabs (each
 * tab is a distinct origin for echo-suppression). Mirrors the in-memory,
 * reload-loses-it posture of the bearer token and content key. Sign-out
 * resets it.
 *
 * Trust model: the id is self-asserted and used ONLY to suppress a client's
 * own echoes. It is not an authorization boundary — the event bus is already
 * scoped per account, so the worst a same-account client could do by spoofing
 * another tab's (random UUID) id is make that tab miss one `note.updated` it
 * would otherwise reconcile on; the tab still reconciles on the next event.
 */

function newClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback for environments without crypto.randomUUID. Prefer CSPRNG bytes;
  // the id is only an echo-suppression tag (not a secret), but avoid a
  // trivially predictable value.
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `cid-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

let clientId = newClientId();

export const clientIdStore = {
  /** This tab's current id. */
  get: (): string => clientId,
  /** Start again with a new id. */
  reset: (): void => {
    clientId = newClientId();
  },
} as const;
