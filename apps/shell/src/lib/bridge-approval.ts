/**
 * The approval secret a bridge gives this browser, and the code that carries it.
 *
 * A bridge opens `/connect?code=<fingerprint>#s=<secret>`. What follows the `#` is
 * never sent to any server, and the secret authenticates every wrap this browser
 * makes for that bridge, so that the server cannot make one of its own. It stays
 * out of every request: it is taken out of the address before the router starts
 * (the lock guard carries a location's hash into a `?return=` query, and a page's
 * address goes out as a `Referer`), and it is kept in this tab alone until the approve.
 *
 * No wasm here: the page's entry runs this before anything else.
 */

const STORAGE_KEY = "superstow-bridge-approval";
const FINGERPRINT_CHARS = 10;
const SECRET_CHARS = 16;
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]+$/;

/** A code as typed: case-insensitive, spaces and dashes optional, and the Crockford
 *  look-alikes (I, L as 1; O as 0) folded. */
export function foldCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

export const isApprovalSecret = (secret: string): boolean =>
  secret.length === SECRET_CHARS && CROCKFORD.test(secret);

/** A bridge code alone, as `XXXXX-XXXXX`, or null. The only part ever looked up. */
export function normaliseCode(code: string): string | null {
  const raw = foldCode(code);
  if (raw.length !== FINGERPRINT_CHARS || !CROCKFORD.test(raw)) return null;
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

/** What a person typed or a link gave: the code, and the secret if it carried one. */
export function parseApprovalCode(
  code: string,
): { readonly fingerprint: string; readonly secret: string | null } | null {
  const raw = foldCode(code);
  const fingerprint = normaliseCode(raw.slice(0, FINGERPRINT_CHARS));
  if (fingerprint === null) return null;
  if (raw.length === FINGERPRINT_CHARS) return { fingerprint, secret: null };
  const secret = raw.slice(FINGERPRINT_CHARS);
  return isApprovalSecret(secret) ? { fingerprint, secret } : null;
}

/** Whether a fragment holds a secret. Any other is a link to a section. */
const holdsSecret = (hash: string) => new URLSearchParams(hash.replace(/^#/, "")).has("s");

/**
 * Take the secret out of the address, before anything can read it. This tab's
 * history and whatever is built from the location no longer hold it from here on.
 * The browser's own record of visited addresses does, which no page can change.
 * Kept for this tab only, since a locked page signs in and unlocks first, and comes
 * back here with the query alone.
 */
export function captureApprovalLink(): void {
  if (!holdsSecret(window.location.hash)) return;
  const secret = new URLSearchParams(window.location.hash.slice(1)).get("s") ?? "";
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + window.location.search,
  );
  const code = normaliseCode(new URLSearchParams(window.location.search).get("code") ?? "");
  if (code === null || !isApprovalSecret(secret)) return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ code, secret }));
  } catch {
    // Storage refused: the person types the whole code instead.
  }
}

/**
 * Now, and at every change of the address that does not load the page: a link pasted
 * into a page already on it changes only the fragment. The browser says so with
 * `popstate` and then `hashchange`. These listeners are added before the router's,
 * so they run first and it never sees the secret.
 */
export function watchApprovalLinks(): void {
  captureApprovalLink();
  window.addEventListener("popstate", captureApprovalLink);
  window.addEventListener("hashchange", captureApprovalLink);
}

/** An address to carry somewhere, without the fragment if it holds a secret. */
export function withoutApprovalSecret(address: string): string {
  const at = address.indexOf("#");
  return at !== -1 && holdsSecret(address.slice(at)) ? address.slice(0, at) : address;
}

/** The secret a link gave for this code, if one did. */
export function approvalSecretFor(fingerprint: string): string | null {
  try {
    const kept: unknown = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "null");
    if (typeof kept !== "object" || kept === null) return null;
    const { code, secret } = kept as { code?: unknown; secret?: unknown };
    return code === fingerprint && typeof secret === "string" && isApprovalSecret(secret)
      ? secret
      : null;
  } catch {
    return null;
  }
}

export function forgetApprovalSecret(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was kept, then.
  }
}
