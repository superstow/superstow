/**
 * Per-tab client identifier. Sent as `x-client-id` on every request and in
 * the WebSocket `hello` frame so the server can exclude echoing a client its
 * own writes — the notes store subscribes to `note.updated` to reconcile
 * remote edits, and without origin exclusion every one of the client's own
 * saves would echo back and trigger a redundant refetch.
 *
 * Generated once per page load; not persisted, not shared across tabs (each
 * tab is a distinct origin for echo-suppression). Mirrors the in-memory,
 * reload-loses-it posture of the bearer token and content key.
 *
 * Trust model: the id is self-asserted and used ONLY to suppress a client's
 * own echoes. It is not an authorization boundary — the event bus is already
 * scoped per account, so the worst a same-account client could do by spoofing
 * another tab's (random UUID) id is make that tab miss one `note.updated` it
 * would otherwise reconcile on; the tab still reconciles on the next event.
 *
 * State lives in the encapsulated `ClientIdStore` (see ./client-id/store);
 * this file is the module entry point. Callers use `clientIdStore.get()` and
 * `clientIdStore.reset()` directly.
 */

export { type ClientIdStore, clientIdStore, createTestClientIdStore } from "./client-id/store";
